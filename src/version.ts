/** Build identifier stamped by CI via MSGR_BUILD_SHA; "dev" for local runs. */
export const buildSha: string = process.env['MSGR_BUILD_SHA'] || 'dev'
