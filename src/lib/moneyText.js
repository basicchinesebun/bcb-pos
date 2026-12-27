// Finds the amount in a bank alert such as "ໄດ້ຮັບເງິນ 34,990 ກີບ" or
// "+34.990,00 LAK". Returns every amount it could be, never a guess: the caller
// only acts when exactly one unpaid bill has one of them.
const CUR = '(?:ກີບ|ກິບ|LAK|KIP|₭|กีบ)'
const NUM = '\\d{1,3}(?:[.,\\u00a0 ]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?'
const BALANCE = /(ຍອດເຫຼືອ|ຍອດຄົງເຫຼືອ|ຄົງເຫຼືອ|ยอดคงเหลือ|คงเหลือ|balance|\bbal\b)[^\d]{0,20}$/i
const OUT = /(ໂອນອອກ|ຖອນ|ຈ່າຍອອກ|ຄືນເງິນ|โอนออก|ถอน|\bdebit|\bwithdraw|\brefund|\bsent\b)/i

const LAO = '໐໑໒໓໔໕໖໗໘໙'
function toNumber(s) {
  s = s.replace(/[\u00a0 ]/g, '')
  const cents = s.match(/[.,]\d{1,2}$/)
  if (cents) s = s.slice(0, -cents[0].length)
  return Number(s.replace(/[.,]/g, ''))
}

export function readAmounts(text) {
  const t = String(text || '').replace(/[໐-໙]/g, d => LAO.indexOf(d))
  if (OUT.test(t)) return []
  const pick = src => {
    const out = new Set()
    for (const m of t.matchAll(new RegExp(src, 'gi'))) {
      const n = toNumber(m[1])
      const at = m.index + m[0].indexOf(m[1])
      if (n >= 1000 && n <= 50000000 && !BALANCE.test(t.slice(0, at))) out.add(n)
    }
    return [...out]
  }
  const near = pick(`(?<![\\d.,])(${NUM})\\s*${CUR}`)
  if (near.length) return near
  const after = pick(`${CUR}\\s*:?\\s*\\+?\\s*(${NUM})(?![\\d])`)
  if (after.length) return after
  // No currency word: only numbers written with separators, so an account or
  // reference number is not read as money.
  return pick('(?<![\\d.,])(\\d{1,3}(?:[.,]\\d{3})+(?:[.,]\\d{2})?)(?![\\d])')
}
