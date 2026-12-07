import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const CHECKIN_URL = 'https://glados.rocks/api/user/checkin'
const STATUS_URL = 'https://glados.rocks/api/user/status'
const PAGE_URL = 'https://glados.rocks/console/checkin'
const text = value => String(value ?? '').trim()
const verification = /captcha|turnstile|recaptcha|hcaptcha|challenge|human verification|verify.{0,20}human|人机|验证码|安全验证/i
const authentication = /not logged|unauthori|login required|please log|session expired|登录|登陆|cookie.{0,15}(invalid|expired)/i
const already = /please try tomorrow|checkin repeats|already (checked|signed)|今日已签到|今天已签到|重复签到/i

function result(ok, status, message) {
return { ok, status, message }
}

async function request(url, options) {
const response = await fetch(url, {
...options,
redirect: 'error',
signal: AbortSignal.timeout(20000),
})
const body = await response.text()
let data
try { data = JSON.parse(body) } catch {}
const message = text(data?.message)
return {
status: response.status,
ok: response.ok,
data,
message,
// Only inspect HTML for challenge detection, never print its contents.
challenge: verification.test(message) ||
(!data && verification.test(body.slice(0, 200000))),
}
}

export async function checkIn(cookie) {
if (!text(cookie)) return result(false, 'COOKIE_MISSING', 'Repository secret GLADOS is empty.')
const headers = {
cookie: text(cookie),
referer: PAGE_URL,
'user-agent': 'GLaDOS-Checkin/2',
}
let checkin
try {
checkin = await request(CHECKIN_URL, {
method: 'POST',
headers: { ...headers, 'content-type': 'application/json' },
body: JSON.stringify({ token: 'glados.one' }),
})
} catch {
return result(false, 'REQUEST_ERROR', 'Check-in request failed or timed out. No automatic POST retry was made.')
}

if (checkin.challenge) {
return result(false, 'HUMAN_VERIFICATION_REQUIRED',
'Complete the verification and check-in in your browser: ' + PAGE_URL)
}
if (checkin.status === 429) {
return result(false, 'RATE_LIMITED', 'Server rate limit reached. Retry later.')
}
if (checkin.status === 401 || authentication.test(checkin.message)) {
return result(false, 'COOKIE_INVALID', 'Login expired. Update repository secret GLADOS.')
}
if (checkin.status === 403) {
return result(false, 'ACCESS_DENIED',
'Server denied this request. This may require browser verification; Cookie expiry is not confirmed. ' + PAGE_URL)
}
if (!checkin.ok) {
return result(false, 'HTTP_ERROR', 'Check-in returned HTTP ' + checkin.status + '.')
}
if (!checkin.data || typeof checkin.data !== 'object') {
return result(false, 'INVALID_RESPONSE', 'Check-in did not return a JSON object.')
}

const isAlready = already.test(checkin.message)
// A generic message, including an error message with HTTP 200, is not success.
if (!isAlready && checkin.data.code !== 0) {
return result(false, 'CHECKIN_REJECTED',
'Server code: ' + JSON.stringify(checkin.data.code ?? null) +
'; message: ' + (() => {
let message = checkin.message || '(missing message)'
for (const secret of [text(cookie), text(process.env.NOTIFY)]) {
if (secret) message = message.split(secret).join('[REDACTED]')
}
return message.replace(/(token|cookie|authorization|password|secret)\s*[:=]\s*[^\s;,]+/gi, '$1=[REDACTED]').slice(0, 500)
})() + '; review: ' + PAGE_URL)
}
const outcome = result(true, isAlready ? 'ALREADY_CHECKED_IN' : 'CHECKIN_SUCCESS',
isAlready ? 'Already checked in today.' : 'Server confirmed check-in success.')

// Balance lookup is supplementary. Failure must not erase confirmed check-in.
try {
const status = await request(STATUS_URL, { method: 'GET', headers })
const days = status.data?.data?.leftDays
if (status.ok && days !== null && days !== undefined &&
text(days) !== '' && Number.isFinite(Number(days))) {
outcome.message += ' Remaining days: ' + Number(days).toFixed(2)
} else {
outcome.message += ' Balance lookup unavailable.'
}
} catch {
outcome.message += ' Balance lookup unavailable.'
}
return outcome
}

async function notify(outcome) {
const token = text(process.env.NOTIFY)
if (!token) return
try {
const response = await fetch('https://www.pushplus.plus/send', {
method: 'POST',
headers: { 'content-type': 'application/json' },
body: JSON.stringify({
token,
title: 'GLaDOS ' + outcome.status,
content: outcome.message,
template: 'txt',
}),
signal: AbortSignal.timeout(15000),
redirect: 'error',
})
const payload = await response.json()
if (!response.ok || payload.code !== 200) console.warn('PushPlus notification failed.')
} catch {
console.warn('PushPlus notification failed.')
}
}

async function main() {
const outcome = await checkIn(process.env.GLADOS)
console.log(outcome.status + ': ' + outcome.message)
if (process.env.GITHUB_STEP_SUMMARY) {
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
'## GLaDOS check-in\n\n' + outcome.status + '\n\n' + outcome.message + '\n')
}
await notify(outcome)
if (!outcome.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
main().catch(() => {
console.error('UNEXPECTED_ERROR: Check-in could not be completed.')
process.exitCode = 1
})
}
