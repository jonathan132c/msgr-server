import { describe, expect, it } from 'vitest'
import { NICKNAME_PATTERN, RESERVED_NICKNAMES, checkNickname } from './reserved-nicknames.js'

describe('checkNickname', () => {
  it('case-folds before validating, so "Admin" is reserved rather than malformed', () => {
    expect(checkNickname('Admin')).toEqual({ kind: 'reserved' })
    expect(checkNickname('SUPPORT')).toEqual({ kind: 'reserved' })
    expect(checkNickname('msgr')).toEqual({ kind: 'reserved' })
  })

  it('accepts and folds a valid nickname', () => {
    expect(checkNickname('Rowan')).toEqual({ kind: 'ok', nickname: 'rowan' })
    expect(checkNickname('_x9')).toEqual({ kind: 'ok', nickname: '_x9' })
    expect(checkNickname('a'.repeat(32))).toEqual({ kind: 'ok', nickname: 'a'.repeat(32) })
  })

  it.each(['ab', '9bad', 'a'.repeat(33), 'row.an', 'row an', '', 'rówan'])('refuses %j as invalid', (nickname) => {
    expect(checkNickname(nickname)).toEqual({ kind: 'invalid' })
  })

  it('holds only names that would otherwise be valid, so every entry is reachable', () => {
    expect(RESERVED_NICKNAMES.size).toBeGreaterThan(0)
    for (const name of RESERVED_NICKNAMES) expect(NICKNAME_PATTERN.test(name), name).toBe(true)
  })
})
