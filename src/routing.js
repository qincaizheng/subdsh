import { PublicError } from './store.js'

const ref = ({ provider, model }) => provider + '/' + model

// A registered, enabled router is authoritative. Never switch to native mode
// because its import, normalization or authorization failed.
export function modelRouting(ctx, load) {
  async function policy() {
    const row = ctx
      .get('settings')
      ?.describe()
      .find((r) => r.ns === 'subagent-model-router')
    if (!row) return null
    const config = { ...row.value, ...row.base, ...row.user }
    if (config.takeoverNativeTool === false) return null
    const router = await load('@qdd/dsh-subagent-model')
    const roles = router.normalizeRoles(config.roles).map((role) => {
      const { provider, model, reasoningEffort } = router.resolveDispatchRoute(
        undefined,
        undefined,
        role,
        undefined,
      )
      return {
        role: role.id,
        route: {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
      }
    })
    return { roles, defaultRole: config.defaultRole }
  }
  async function nativeModels(provider) {
    try {
      return (await ctx.llm.listModels(provider)).map((m) => ({
        provider,
        model: m.id,
      }))
    } catch (cause) {
      throw new PublicError(
        'Cannot read model catalog for provider: ' + provider,
        { cause },
      )
    }
  }
  return {
    async listModels() {
      const p = await policy()
      if (p) {
        const groups = new Map()
        for (const { role, route } of p.roles) {
          const model = ref(route)
          if (!groups.has(model)) groups.set(model, { model, roles: [] })
          groups.get(model).roles.push(role)
        }
        return { routing: 'role', models: [...groups.values()] }
      }
      const catalogs = await Promise.all(
        ctx.llm.listProviders().map(async ({ id }) => {
          try {
            return { routes: await nativeModels(id) }
          } catch (error) {
            console.error('[task-mcp]', error.message)
            return { unavailable: id, routes: [] }
          }
        }),
      )
      return {
        routing: 'native',
        models: catalogs.flatMap((c) =>
          c.routes.map((route) => ({ model: ref(route), roles: [] })),
        ),
        unavailableProviders: catalogs
          .filter((c) => c.unavailable)
          .map((c) => c.unavailable),
      }
    },
    async select(role, model) {
      const p = await policy()
      if (p) {
        let candidates = p.roles
        const id = role ?? (!model ? p.defaultRole : undefined)
        if (id) candidates = candidates.filter((c) => c.role === id)
        if (model) candidates = candidates.filter((c) => ref(c.route) === model)
        if (!id && !model)
          throw new PublicError('Select a role or model from list_models')
        if (!candidates.length)
          throw new PublicError(
            'Role or model not permitted by role configuration',
          )
        if (candidates.length > 1)
          throw new PublicError('Multiple roles use this model; specify role')
        return candidates[0]
      }
      if (role)
        throw new PublicError(
          'Role routing is not enabled; use model instead of role',
        )
      if (!model) throw new PublicError('Select a model from list_models')
      const provider = model.slice(0, model.indexOf('/'))
      if (
        !model.includes('/') ||
        !ctx.llm.listProviders().some((p) => p.id === provider)
      )
        throw new PublicError('Unknown model; use list_models')
      const route = (await nativeModels(provider)).find((r) => ref(r) === model)
      if (!route) throw new PublicError('Unknown model; use list_models')
      return { role: null, route }
    },
  }
}
