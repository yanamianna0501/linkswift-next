import Ajv2020 from 'ajv/dist/2020.js'
import schema from './v1.json' with { type: 'json' }
import { isEnvelope, isReply, type Envelope, type Request } from '../src/index'

const validateShape = new Ajv2020({ strict: true }).compile(schema)

// The codec also checks byte limits, agreement of both SHA-256 fields and,
// when a request is supplied, the reply shape, correlation ID and page bounds.
export function validateV1(value: unknown, request?: Request): value is Envelope {
  return validateShape(value) && (request ? isReply(value, request) : isEnvelope(value))
}
