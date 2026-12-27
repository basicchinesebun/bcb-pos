import { createHash, timingSafeEqual } from 'crypto'
import { supabase } from '../../../lib/supabase'
import { SELF_MARK, PAY_WINDOW, KEEP_APART, giveQueue } from '../../../lib/selfOrder'
import { readAmounts } from '../../../lib/moneyText'

export const dynamic = 'force-dynamic'

// The shop's Android phone forwards each OnePay Shop alert here. When the
// amount belongs to exactly one unpaid self-order bill, that bill is marked
// paid and gets its queue number; the till then prints the receipt.
const hash = s => createHash('sha256').update(String(s)).digest()
const log = (action, detail) => supabase.from('audit_log')
  .insert({ staff_name: 'OnePay Shop', action, detail }).then(() => {}, () => {})

// A preorder or a counter sale of this amount just now, or one on the customer
// screen this minute.
async function rivals(total) {
  const [near, screen] = await Promise.all([
    supabase.from('orders').select('type,discount_reason,created_at').eq('total', total).eq('cancelled', false)
      .gte('created_at', new Date(Date.now() - KEEP_APART).toISOString()),
    supabase.from('shop_config').select('value').eq('key', 'display_order').maybeSingle(),
  ])
  if (near.error || screen.error) return true
  let showing = 0
  try { showing = JSON.parse(screen.data?.value || '{}').total || 0 } catch (_) {}
  return showing === total || near.data.some(o => o.type === 'online' ||
    (o.discount_reason !== SELF_MARK && Date.now() - new Date(o.created_at) < 10 * 60000))
}

export async function POST(req) {
  const secret = process.env.PAYMENT_NOTIFY_TOKEN
  if (!secret) return Response.json({ ok: false, why: 'off' }, { status: 503 })
  const given = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || req.headers.get('x-token') || ''
  if (!timingSafeEqual(hash(given), hash(secret))) {
    await new Promise(r => setTimeout(r, 500))
    return Response.json({ ok: false, why: 'token' }, { status: 401 })
  }
  // The alert is free text and may hold line breaks or quotes that break JSON,
  // so plain text is accepted as it is.
  const raw = (await req.text()).slice(0, 4000)
  let text = raw
  try { const b = JSON.parse(raw); if (b && typeof b === 'object') text = [b.title, b.text].filter(Boolean).join('\n') } catch (_) {}

  const amounts = readAmounts(text)
  if (!amounts.length) {
    // Keep only the shape of the message: enough to fix the reader, no names.
    await log('money_unread', text.replace(/\d/g, '9').replace(/[A-Za-z]/g, 'a').slice(0, 160))
    return Response.json({ ok: true, result: 'no-amount' })
  }
  try {
    const { data, error } = await supabase.from('orders').select('id,qnum,total,paid,created_at')
      .eq('type', 'walkin').eq('discount_reason', SELF_MARK).eq('cancelled', false)
      .in('total', amounts).gte('created_at', new Date(Date.now() - KEEP_APART).toISOString())
    if (error) throw error
    const open = data.filter(o => !o.paid && Date.now() - new Date(o.created_at) < PAY_WINDOW)
    if (open.length === 1) {
      const bill = open[0]
      // A counter sale or a preorder can bring in the same round amount. If one
      // is around, whose money this is stays for staff to say.
      if (bill.total % 1000 === 0 && await rivals(bill.total)) {
        await log('money_check', bill.total.toLocaleString('en-US'))
        return Response.json({ ok: true, result: 'ask-staff' })
      }
      const { row, changed } = await giveQueue(supabase, bill.id,
        { paid: true, payment_method: 'qr', paid_amount: bill.total, status: 'confirmed' }, { onlyUnpaid: true })
      if (!changed) return Response.json({ ok: true, result: row?.paid ? 'already' : 'cancelled' })
      await log('money_in', `#${String(row.qnum).padStart(4, '0')} · ${bill.total.toLocaleString('en-US')}`)
      return Response.json({ ok: true, result: 'paid', qnum: row.qnum })
    }
    if (!open.length && data.some(o => o.paid)) return Response.json({ ok: true, result: 'already' })
    // Counter sales end in 000 and are taken by staff, so they are not news.
    const odd = amounts.filter(a => a % 1000)
    if (odd.length) await log('money_unmatched', odd.map(a => a.toLocaleString('en-US')).join(' / '))
    return Response.json({ ok: true, result: open.length ? 'unclear' : 'no-bill' })
  } catch (e) {
    console.error('payment-notify', e)
    return Response.json({ ok: false, why: 'db' }, { status: 502 })
  }
}
