// Bills customers make themselves on /order.
//
// They get a queue number only once paid, so a bill nobody pays leaves no gap.
// Until then qnum holds a random negative number: the column cannot be empty,
// and it lets the phone find its own bill again after a dropped connection.
//
// They pay the menu price. Only when another bill nearby has the same total
// does the later one go down 1 kip at a time (21,999, 21,998), to tell them apart.
export const SELF_MARK = 'ສັ່ງເອງ'
export const PAY_WINDOW = 30 * 60 * 1000 // how long after ordering money is still matched
export const KEEP_APART = 45 * 60 * 1000 // no two bills this close share an amount

export const isSelf = o => o?.discount_reason === SELF_MARK
export const qLabel = q => (q > 0 ? String(q).padStart(4, '0') : 'ລໍຈ່າຍ')
export const unpaidKey = () => -(1 + Math.floor(Math.random() * 2e9))

// Applies `patch` and hands out the next queue number, in one write, so a bill
// is never paid without a number. Staff and the bank alert can both land at
// once: only the first gets through, the other is told what is there now.
// onlyUnpaid: do nothing to a bill that is already paid or cancelled.
export async function giveQueue(db, id, patch, { onlyUnpaid = false } = {}) {
  const read = async () => {
    const { data, error } = await db.from('orders').select('*').eq('id', id).maybeSingle()
    if (error) throw error
    return data
  }
  const now = await read()
  if (!now) throw new Error('ບໍ່ພົບບິນ')
  if (onlyUnpaid && (now.paid || now.cancelled)) return { row: now, changed: false }
  let change = patch
  if (!(now.qnum > 0)) {
    const { data: q, error } = await db.rpc('next_qnum', { p_key: 'next_queue_walkin' })
    if (error || q == null) throw new Error('ອອກເລກຄິວບໍ່ໄດ້: ' + (error?.message || 'no value'))
    change = { ...patch, qnum: q }
  }
  let w = db.from('orders').update(change).eq('id', id).eq('qnum', now.qnum)
  if (onlyUnpaid) w = w.eq('paid', false).eq('cancelled', false)
  const { data, error } = await w.select('*')
  if (error) throw error
  if (data?.length) return { row: data[0], changed: true }
  // Someone else numbered it a moment ago. Keep their number.
  if (onlyUnpaid) return { row: await read(), changed: false }
  const { data: again, error: e2 } = await db.from('orders').update(patch).eq('id', id).select('*')
  if (e2) throw e2
  return { row: again?.[0] || await read(), changed: true }
}
