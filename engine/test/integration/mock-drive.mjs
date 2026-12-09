import { createInterface } from 'node:readline'
import { faultModes, getFixture, startMockDrive } from '../../../mock-drive/src/server.mjs'

const drive = await startMockDrive({ slowDelayMs: Number(process.argv[2] ?? 4) })
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n')
send({ origin: drive.origin, crossOrigin: drive.crossOrigin, faultModes })

try {
  for await (const line of createInterface({ input: process.stdin })) {
    const command = JSON.parse(line)
    if (command.fixture) {
      send(getFixture(command.fixture))
    } else if (command.records) {
      send(drive.records)
    } else {
      throw new Error('Unknown mock drive test command')
    }
  }
} finally {
  await drive.close()
}
