import Ajv2020 from 'ajv/dist/2020.js'
import schema from './v1.json' with { type: 'json' }
import { isEnvelope, isReply, type Envelope, type Request } from '../src/index'

const validateShape = new Ajv2020({ strict: true }).compile(schema)

// Draft 2020-12 has no aggregate byte count or cross-field comparisons.
// Apply the same semantic checks as the wire codec after schema validation.
export function validateV1(value: unknown, page?: Extract<Request, { op: 'chunks' }>): value is Envelope {
  return validateShape(value) && (page ? isReply(value, page) : isEnvelope(value))
}
