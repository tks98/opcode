import { describe, expect, it } from 'vitest'
import { listeningPorts } from '../src/lib/linux/UnkernelMachine.svelte.js'

describe('listeningPorts', () => {
  it('finds servers listening on every address, from /proc/net/tcp and tcp6', () => {
    const proc = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1',
      '   1: 0100007F:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1', // 127.0.0.1 only
      '   2: 0100007F:1F40 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 3 1', // a connection
      '  sl  local_address                         remote_address                        st',
      '   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000',
      '   1: 00000000000000000000000000000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000',
    ].join('\n')
    expect(listeningPorts(proc)).toEqual([8000, 8080])
    expect(listeningPorts('')).toEqual([])
  })
})
