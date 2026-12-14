import { readFileSync } from 'node:fs'
import Ajv2020 from 'ajv/dist/2020.js'
import { expect, it } from 'vitest'
import { isSource } from '../../src/index'

const schema = JSON.parse(readFileSync(new URL('../../schema/v1.json', import.meta.url), 'utf8'))
const validate = new Ajv2020({ strict: true }).compile(schema.$defs.Header)

it('accepts HTAB and rejects all other ASCII controls in HTTP field values', () => {
  for (let code = 0; code <= 127; code++) {
    const header = ['authorization', 'a' + String.fromCharCode(code) + 'b']
    const valid = code === 9 || (code >= 32 && code < 127)
    expect(validate(header), String(code)).toBe(valid)
    expect(isSource({ url: 'https://example.org/', headers: [header], cookies: [] }), String(code)).toBe(valid)
  }
})
