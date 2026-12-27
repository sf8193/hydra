import { describe, test, expect } from 'bun:test'
import { modelAliasOf } from '../../shared/constants.js'

describe('modelAliasOf', () => {
  test('a model an alias names is its shortest alias', () => {
    expect(modelAliasOf('claude-opus-5-6[1m]')).toBe('opus')
    expect(modelAliasOf('claude-sonnet-5-5[1m]')).toBe('sonnet-5-5')
    expect(modelAliasOf('claude-haiku-4-5-20251001')).toBe('haiku')
  })

  test('a bare id gets the alias of its 1M window', () => {
    expect(modelAliasOf('claude-fable-5-2')).toBe('fable')
  })

  test('a claude model no alias names is its id without the prefix and window suffix', () => {
    expect(modelAliasOf('claude-opus-4-6[1m]')).toBe('opus-4-6')
  })

  test('a blank model, or a name that is no claude id (a Bedrock ARN carries an account id), has none', () => {
    expect(modelAliasOf(undefined)).toBeUndefined()
    expect(modelAliasOf('  ')).toBeUndefined()
    expect(modelAliasOf('arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123')).toBeUndefined()
  })
})
