// Pure byte relay: closing a client never disposes the DSH task host.
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { homedir } from 'node:os'
const socket = createConnection(
  process.argv[2] ??
    join(
      process.env.DSH_HOME || join(homedir(), '.dsh'),
      'task-mcp',
      'mcp.sock',
    ),
)
socket.once('connect', () => {
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
socket.on('error', (e) => {
  console.error('Cannot connect to DSH task host:', e.code)
  process.exitCode = 1
})
socket.once('close', () => {
  process.stdin.destroy()
})
