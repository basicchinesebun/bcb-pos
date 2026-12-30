'use client'

import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import ClosedOverlay from '../../components/ClosedOverlay'
import { SELF_MARK, KEEP_APART, unpaidKey } from '../../lib/selfOrder'

const TICKET_KEY = 'bcb-order-ticket'
const TICKET_LIFE = 6 * 60 * 60 * 1000

const ATTEMPT_KEY = 'bcb-order-attempt'
const pause = ms => new Promise(r => setTimeout(r, ms))
// The database client keeps retrying quietly for a long time without a
// connection; a customer at the counter should hear about it in seconds.
const within = (ms, job) => Promise.race([job, pause(ms).then(() => { throw new Error('network timeout') })])
const store = (key, v) => {
  try { v ? localStorage.setItem(key, JSON.stringify(v)) : localStorage.removeItem(key) } catch (_) {}
}
const load = key => { try { return JSON.parse(localStorage.getItem(key) || 'null') } catch (_) { return null } }

// The bank alert only says how much came in, so each bill needs an amount of
// its own: full price, or 1 kip less at a time while another bill has it. Paid
// self-orders count too, or a late second alert could pay the next customer's
// bill. Run after the bill is
// written: phones that send in the same moment only see each other then, and
// the earliest bill keeps its price.
async function settleAmount(bill) {
  let { total, discount } = bill
  try {
    for (let clean = 0, n = 0; clean < 2 && n < 8; n++) {
      if (n) await pause(350)
      const since = new Date(Date.now() - KEEP_APART).toISOString()
      const { data: near, error } = await supabase.from('orders').select('id,total,paid,discount_reason')
        .eq('type', 'walkin').eq('cancelled', false).lt('id', bill.id).gte('created_at', since)
      if (error) break
      // Finished counter sales are left out: their money is already in.
      const data = near.filter(o => !o.paid || o.discount_reason === SELF_MARK)
      const used = new Set(data.map(o => o.total))
      if (!used.has(total)) { clean++; continue }
      clean = 0
      // Phones sending together each skip one place per bill ahead of them.
      let off = Math.max(1, data.filter(o => o.total === total).length)
      while (used.has(total - off)) off++
      if (total - off < 1000) break
      const { data: ok } = await supabase.from('orders')
        .update({ total: total - off, discount: discount + off, discount_reason: SELF_MARK })
        .eq('id', bill.id).eq('paid', false).select('id')
      if (!ok?.length) break
      total -= off; discount += off
    }
  } catch (_) {}
  return { total, discount }
}

// The payment tablet is split into screens 1-4. Each unpaid bill holds one, so
// the customer is told "screen 2". Kept in bag_type, a column the shop never
// used. The earliest bill wins a clash.
const SCREENS = [1, 2, 3, 4]
const SCREEN_LIFE = 10 * 60 * 1000
async function takeScreen(bill, screen, fresh) {
  try {
    for (let n = 0; n < 6; n++) {
      if (n) await pause(350)
      const { data, error } = await supabase.from('orders').select('id,bag_type')
        .eq('type', 'walkin').eq('paid', false).eq('cancelled', false).neq('id', bill.id)
        .gte('created_at', new Date(Date.now() - SCREEN_LIFE).toISOString())
      if (error) return screen
      const lost = screen && data.some(o => o.bag_type === screen && o.id < bill.id)
      if (screen && !lost) { if (n) return screen; if (!fresh) return screen; continue }
      const free = SCREENS.filter(s => !data.some(o => o.bag_type === s))
      // Phones sending in the same moment each skip one place per earlier bill.
      const ahead = fresh ? data.filter(o => !o.bag_type && o.id < bill.id).length : 0
      const next = free[ahead] || null
      if (next === screen) return screen
      const { error: failed } = await supabase.from('orders').update({ bag_type: next }).eq('id', bill.id)
      if (failed) return screen
      screen = next
      if (!screen) return null
    }
  } catch (_) {}
  return screen
}

// Was the bill of an earlier try written after all? A dropped connection can
// lose the answer after the database has already saved the order.
async function findBill(att) {
  const { data, error } = await supabase.from('orders').select('id,qnum,total,discount')
    .eq('type', 'walkin').eq('qnum', att.row.qnum).gte('created_at', new Date(att.at - 60000).toISOString()).limit(1)
  if (error) throw error
  return data[0] || null
}

const giveBack = async att => {
  const back = {}
  Object.entries(att.deltas).forEach(([i, q]) => { back[i] = -q })
  await supabase.rpc('deduct_stock', { p_key: 'stock_shop', p_deltas: back })
}

// Put an unpaid bill's buns back and close it, so the customer can change the
// order. Does nothing if the money has already arrived.
async function dropBill(t) {
  const { data, error } = await supabase.from('orders').update({ cancelled: true, cancel_reason: 'ລູກຄ້າແກ້ເອງ' })
    .eq('id', t.id).eq('paid', false).eq('status', 'pending').eq('cancelled', false).select('id')
  if (error) throw error
  if (data.length && t.deltas) await giveBack(t)
  return data.length > 0
}

const kip = n => (n || 0).toLocaleString('en-US') + ' ກີບ'
const clean = n => String(n || '').replace(/\s+/g, ' ').trim()
const sum = bag => Object.values(bag).reduce((a, b) => a + b, 0)
const LAO = "'Noto Sans Lao', sans-serif"
const HEAD = "'Noto Sans Lao Looped', 'Noto Sans Lao', sans-serif"
const NUM = "'Fredoka', 'Noto Sans Lao', sans-serif"
const CATS = [
  { name: 'ເມນູມື້ນີ້', img: '/order/today.webp', has: () => true },
  { name: 'ສາລາເປົາ', img: '/order/bun.webp', has: n => n.includes('ລາເປົາ') },
  { name: 'ໝັນໂຖ', img: '/order/man.webp', has: n => /^(ໝ|ຫມ)ັນໂຖ/.test(n) },
]
const CSS = `
.op{font-family:${LAO};color:#2b1a0e;font-size:16px;line-height:1.45;-webkit-tap-highlight-color:transparent}
.op button{font:inherit;color:inherit;border:0;background:none;padding:0;cursor:pointer;touch-action:manipulation;transition:none;transform:none}
.op button:focus-visible{outline:3px solid #5c3a20;outline-offset:2px}
.op .bob{animation:op-bob 4.5s ease-in-out infinite;transform-origin:60% 100%}
@keyframes op-bob{50%{transform:translateY(-2%) rotate(-1deg)}}
.op .cream{background:#fbf1e6}
.op .choco{background:radial-gradient(circle at 78% 60%,#8a5632,#5e371f 75%)}
.op .tray{overflow-x:auto;scrollbar-width:none}.op .tray::-webkit-scrollbar{display:none}
@media (prefers-reduced-motion:reduce){.op .bob{animation:none}}`

export default function OrderPage() {
  const [step, setStep] = useState('menu') // menu | review | ticket
  const [menus, setMenus] = useState([])
  const [prices, setPrices] = useState([])
  const [stock, setStock] = useState([])
  const [images, setImages] = useState({})
  const [shopOpen, setShopOpen] = useState(true)
  const [codeValid, setCodeValid] = useState(null)
  const [shopInfo, setShopInfo] = useState({ name: 'Basic Chinese Bun' })
  const [branches, setBranches] = useState([])
  const [loading, setLoading] = useState(true)
  const [isOnline, setIsOnline] = useState(true)
  const [bags, setBags] = useState([{}])
  const [cur, setCur] = useState(0)
  const [cat, setCat] = useState(0)
  const [hero, setHero] = useState(0)
  const [calm, setCalm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ticket, setTicket] = useState(null) // the order just sent
  const [note, setNote] = useState('')
  const touched = useRef(0), downX = useRef(null), trayRef = useRef(null), scroller = useRef(null)

  // A refresh, or coming back from the bank app, must not lose the bill.
  useEffect(() => {
    const t = load(TICKET_KEY)
    if (t?.id && Date.now() - t.at < TICKET_LIFE) { setTicket(t); setStep('ticket'); return }
    store(TICKET_KEY, null)
    const att = load(ATTEMPT_KEY)
    if (!att?.row || !supabase) return
    // The page was closed in the middle of sending.
    findBill(att).then(async bill => {
      if (bill) return openTicket(att, bill)
      store(ATTEMPT_KEY, null)
      await giveBack(att)
    }).catch(() => {})
  }, [])

  // Follow this one bill until it is handed over. One tiny row, only while the
  // page is on screen, so it costs the database next to nothing.
  useEffect(() => {
    if (!ticket?.id || !supabase || ['done', 'cancelled'].includes(ticket.state)) return
    let stop = false
    const check = async () => {
      if (document.hidden) return
      const { data } = await supabase.from('orders').select('paid,status,done,cancelled,total,qnum').eq('id', ticket.id).maybeSingle()
      if (stop || !data) return
      const state = data.cancelled || data.status === 'rejected' ? 'cancelled' : data.done ? 'done' : data.paid ? 'paid' : 'wait'
      let screen = ticket.screen || null
      if (state === 'wait') screen = Date.now() - ticket.at < SCREEN_LIFE ? await takeScreen(ticket, screen, false) : null
      const late = state === 'wait' && Date.now() - ticket.at >= SCREEN_LIFE
      if (stop || (state === ticket.state && data.total === ticket.total && data.qnum === ticket.qnum
        && late === !!ticket.late && screen === (ticket.screen || null))) return
      if (state === 'done' || (state === 'paid' && ticket.state === 'wait')) navigator.vibrate?.([300, 150, 300])
      const next = { ...ticket, state, screen, late, total: data.total, qnum: data.qnum }
      setTicket(next)
      store(TICKET_KEY, next)
    }
    check()
    const timer = setInterval(check, ticket.state === 'wait' ? 3000 : 6000)
    document.addEventListener('visibilitychange', check)
    return () => { stop = true; clearInterval(timer); document.removeEventListener('visibilitychange', check) }
  }, [ticket])

  useEffect(() => {
    if (!supabase) { setLoading(false); return }
    loadShopData()
    const timer = setTimeout(() => setLoading(false), 6000)
    const channel = supabase.channel('shop-walkin-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_config' }, () => loadShopData())
      .subscribe()
    return () => { supabase.removeChannel(channel); clearTimeout(timer) }
  }, [])

  useEffect(() => {
    const on = () => setIsOnline(true), off = () => setIsOnline(false)
    window.addEventListener('online', on); window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])

  // The picture at the top changes by itself, but not while someone is on it.
  useEffect(() => {
    const m = window.matchMedia('(prefers-reduced-motion: reduce)')
    setCalm(m.matches)
    if (step !== 'menu' || m.matches) return
    const t = setInterval(() => {
      if (!document.hidden && Date.now() - touched.current > 8000) setHero(h => 1 - h)
    }, 6000)
    return () => clearInterval(t)
  }, [step])

  useEffect(() => {
    trayRef.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [cur, bags])

  function applyCfg(cfg) {
    const j = (k, d) => { try { return cfg[k] ? JSON.parse(cfg[k]) : d } catch (_) { return d } }
    setMenus(j('menus', [])); setPrices(j('prices', [])); setStock(j('stock_shop', []))
    setImages(j('menu_images', {})); setBranches(j('branches', []))
    setShopInfo(j('shop_info', { name: 'Basic Chinese Bun' }))
    setShopOpen(j('settings', {}).walkinOn !== false)
    const code = cfg.walkin_code || ''
    setCodeValid(!code || (new URLSearchParams(window.location.search).get('c') || '').toUpperCase() === code.toUpperCase())
  }

  async function loadShopData() {
    // The last known menu first, so a slow line never shows a blank page.
    try { const c = load('bcb-shop-config'); if (c) { applyCfg(c); setLoading(false) } } catch (_) {}
    try {
      const { data, error } = await supabase.from('shop_config').select('*')
      if (error) throw error
      const cfg = {}
      data.forEach(row => { cfg[row.key] = row.value })
      store('bcb-shop-config', cfg)
      applyCfg(cfg)
    } catch (e) { console.error('loadShopData error:', e) }
    finally { setLoading(false) }
  }

  const all = {}
  bags.forEach(b => Object.entries(b).forEach(([i, q]) => { all[i] = (all[i] || 0) + q }))
  const filled = bags.filter(b => sum(b) > 0)
  const total = Object.entries(all).reduce((s, [i, q]) => s + (prices[+i] || 0) * q, 0)
  const over = Object.keys(all).filter(i => all[i] > (stock[i] || 0))

  function say(t) { setNote(t); clearTimeout(say.t); say.t = setTimeout(() => setNote(''), 2600) }

  function change(i, d) {
    if (d > 0 && (all[i] || 0) >= (stock[i] || 0)) { say('ໝົດແລ້ວ ເພີ່ມບໍ່ໄດ້'); return }
    setBags(bags.map((b, k) => {
      if (k !== cur) return b
      const n = { ...b, [i]: (b[i] || 0) + d }
      if (n[i] <= 0) delete n[i]
      return n
    }))
  }

  const toTop = () => { try { scroller.current.scrollTop = 0 } catch (_) {} }
  function newBag() { setBags([...filled, {}]); setCur(filled.length); setCat(0); setStep('menu'); setTimeout(toTop) }
  const bagText = bag => Object.entries(bag).map(([i, q]) => `${clean(menus[+i]?.lo)} ×${q}`).join(', ')

  // Writes the bill, or picks up the one an earlier try already wrote.
  async function send(att, bill) {
    if (!bill) {
      const { data, error } = await within(12000, supabase.from('orders').insert(att.row).select('id,qnum,total,discount').single())
        .catch(error => ({ data: null, error }))
      bill = data
      if (error?.code) {
        // The database said no, so nothing was written: put the buns back.
        store(ATTEMPT_KEY, null)
        await giveBack(att)
        throw error
      }
      // No answer at all: look for the bill before saying it failed.
      for (let n = 0; error && !bill; n++) {
        await pause(1200)
        try { bill = await within(2500, findBill(att)); if (!bill) throw error } catch (e) { if (n >= 1) throw e }
      }
    }
    await openTicket(att, bill)
  }

  async function openTicket(att, bill) {
    const paid = await settleAmount(bill)
    const screen = await takeScreen(bill, null, true)
    const t = { id: bill.id, qnum: bill.qnum, total: paid.total, state: 'wait', screen, at: att.at, deltas: att.deltas, packs: att.packs, bags: att.bags }
    store(TICKET_KEY, t)
    store(ATTEMPT_KEY, null)
    setTicket(t)
    setStep('ticket')
  }

  async function submitOrder() {
    if (!filled.length || busy) return
    setBusy(true)
    try {
      const key = JSON.stringify(filled)
      const old = load(ATTEMPT_KEY)
      if (old?.row) {
        const bill = await within(8000, findBill(old))
        if (bill || old.key === key) { await send(old, bill); return }
        store(ATTEMPT_KEY, null)
        await giveBack(old)
      }
      const items = Object.entries(all).map(([i, qty]) => ({
        menuIdx: +i, name: menus[+i]?.lo || '', qty, price: prices[+i] || 0, sub: (prices[+i] || 0) * qty,
      }))
      const groups = filled.map((b, i) => `ຖົງ ${i + 1}: ${bagText(b)}`)

      // Take the buns off the shelf before writing the order, and let the
      // database decide: the count on this page may be minutes old.
      const { data: taken, error: takeErr } = await supabase.rpc('take_stock', { p_key: 'stock_shop', p_deltas: all })
      if (takeErr) throw takeErr
      if (Array.isArray(taken?.stock)) setStock(taken.stock)
      if (!taken?.ok) { say('ຂໍອະໄພ ບາງເມນູຫາກໍ່ໝົດ ກະລຸນາແກ້ກ່ອນ'); return }

      const att = {
        key, at: Date.now(), deltas: all, packs: filled, bags: groups,
        row: {
          qnum: unpaidKey(), type: 'walkin', status: 'pending', items: JSON.stringify(items),
          total, discount: 0, discount_reason: SELF_MARK,
          bag_type: null, bag_label: groups.join(' | '), done: false, cancelled: false,
        },
      }
      store(ATTEMPT_KEY, att)
      await send(att, null)
    } catch (e) {
      console.error('submitOrder error:', e)
      alert(/fetch|network|load failed|timeout/i.test(e.message || '')
        ? 'ເນັດຂັດຂ້ອງ ຍັງບໍ່ຮູ້ວ່າສົ່ງໄດ້ບໍ\nກະລຸນາກົດສັ່ງອີກຄັ້ງ ລະບົບຈະບໍ່ສ້າງບິນຊ້ຳ'
        : 'ສົ່ງບໍ່ໄດ້ ກະລຸນາກົດສັ່ງອີກຄັ້ງ')
    } finally { setBusy(false) }
  }

  function restart(packs) {
    store(TICKET_KEY, null)
    setTicket(null)
    setBags(packs?.length ? packs : [{}])
    setCur(0); setCat(0)
    setStep(packs?.length ? 'review' : 'menu')
  }

  async function editBill() {
    if (!window.confirm('ຖ້າໂອນແລ້ວ ຢ່າກົດແກ້.\nຍັງບໍ່ໄດ້ໂອນ ແລະ ຢາກແກ້ລາຍການບໍ?')) return
    try {
      if (await dropBill(ticket)) { await loadShopData(); restart(ticket.packs) } else setTicket({ ...ticket })
    } catch (_) { alert('ເນັດຂັດຂ້ອງ ກະລຸນາລອງໃໝ່') }
  }

  const shell = kids => (
    <div className="op" style={{ height: '100dvh', background: '#fff' }}>
      <link rel="stylesheet" precedence="default" href="https://fonts.googleapis.com/css2?family=Noto+Sans+Lao:wght@400;600;800&family=Noto+Sans+Lao+Looped:wght@600;800&family=Fredoka:wght@600;700&display=swap" />
      <style>{CSS}</style>
      <div style={{ position: 'relative', height: '100%', maxWidth: 480, margin: '0 auto', overflow: 'hidden', background: '#fff' }}>
        {!isOnline && <div role="alert" style={{ position: 'absolute', zIndex: 9, top: 0, left: 0, right: 0, padding: 8, textAlign: 'center', fontWeight: 800, background: '#b3261e', color: '#fff' }}>ບໍ່ມີອິນເຕີເນັດ</div>}
        {kids}
        {note && <div role="status" style={{ position: 'absolute', zIndex: 8, left: 16, right: 16, bottom: 190, padding: '14px 16px', borderRadius: 16, textAlign: 'center', fontSize: 18, fontWeight: 800, background: '#b3261e', color: '#fff' }}>{note}</div>}
      </div>
    </div>
  )
  const col = { height: '100%', display: 'flex', flexDirection: 'column' }
  const mid = { flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'safe center', gap: 16, padding: '20px 24px 12px' }
  const h1 = { margin: 0, fontSize: 27, lineHeight: 1.4, fontWeight: 800, fontFamily: HEAD }
  const dark = { background: '#2b1a0e', color: '#fff', fontWeight: 800 }

  // ─── The bill: pay at the tablet, then the queue number ───
  if (step === 'ticket' && ticket) {
    const { state, screen, late } = ticket
    if (state === 'wait') return shell(
      <div className="cream" style={{ ...col, color: '#2b1a0e', textAlign: 'center' }}>
        <div style={mid} role="status">
          {screen ? <>
            <h1 style={h1}>ໄປສະແກນຈ່າຍ<br />ຢູ່ແທັບເລັດໜ້າຮ້ານ</h1>
            <div aria-hidden="true" style={{ width: 290, maxWidth: '100%', boxSizing: 'border-box', border: '8px solid #5c3a20', borderRadius: 26, background: '#fbf1e6', padding: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, color: '#75543f', fontSize: 34, fontWeight: 800, boxShadow: '0 14px 26px -14px rgba(70,40,15,.55)' }}>
              {SCREENS.map(n => <div key={n} style={{ height: 'min(96px, 11dvh)', borderRadius: 14, display: 'grid', placeItems: 'center', background: n === screen ? '#f3b64c' : '#ecdcc5', ...(n === screen && { color: '#2b1a0e', fontSize: 'min(72px, 8.5dvh)', lineHeight: 1 }) }}>{n}</div>)}
            </div>
            <div style={{ fontSize: 34, lineHeight: 1.2, fontWeight: 800, color: '#2b1a0e' }}>QR ເບີ <span data-screen>{screen}</span></div>
          </> : late ? <>
            <h1 style={h1}>ໝົດເວລາຈ່າຍແລ້ວ</h1>
            <div style={{ fontSize: 18, color: '#6b4a33' }}>ຖ້າໂອນແລ້ວ ກະລຸນາແຈ້ງພະນັກງານ</div>
          </> : <>
            <h1 style={h1}>ລໍຖ້າ QR ຫວ່າງ</h1>
            <div style={{ fontSize: 18, color: '#6b4a33' }}>ມີຄົນກຳລັງຈ່າຍຢູ່ ເບີ QR ຈະຂຶ້ນຢູ່ໜ້ານີ້ເອງ</div>
          </>}
          <div>
            <div data-amount style={{ fontSize: 44, lineHeight: 1.15, fontWeight: 700, fontFamily: NUM }}>{kip(ticket.total)}</div>
            <div style={{ fontSize: 16, marginTop: 4, color: '#6b4a33' }}>ຮັບສະເພາະເງິນໂອນ</div>
          </div>
        </div>
        <div style={{ padding: '0 20px calc(18px + env(safe-area-inset-bottom))' }}>
          {!late && <div style={{ fontSize: 18, fontWeight: 600, color: '#6b4a33', marginBottom: 12 }}>ຈ່າຍແລ້ວ ເລກຄິວຈະຂຶ້ນຢູ່ໜ້ານີ້</div>}
          <button onClick={editBill} style={{ width: '100%', minHeight: 50, borderRadius: 16, border: '1.5px solid #8d7361', color: '#6b4a33', fontSize: 16, fontWeight: 600 }}>{late ? 'ສັ່ງໃໝ່' : 'ແກ້ລາຍການ'}</button>
        </div>
      </div>
    )
    const off = state === 'cancelled', ready = state === 'done'
    return shell(
      <div style={{ ...col, background: off ? '#8f2a21' : '#4f6b3a', color: '#fff', textAlign: 'center' }}>
        <div style={mid} role="status">
          {off ? <>
            <h1 style={{ ...h1, fontSize: 32 }}>ບິນນີ້ຍົກເລີກແລ້ວ</h1>
            <div style={{ fontSize: 18 }}>ຖ້າໂອນແລ້ວ ກະລຸນາແຈ້ງພະນັກງານ</div>
          </> : <>
            <svg aria-hidden="true" width="112" height="112" viewBox="0 0 112 112" fill="none"><circle cx="56" cy="56" r="56" fill="#fff" /><path d="M32 58l17 17 32-36" stroke="#4f6b3a" strokeWidth="10" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <h1 style={{ ...h1, fontSize: 34 }}>{ready ? 'ມາຮັບໄດ້ເລີຍ' : 'ຈ່າຍແລ້ວ'}</h1>
            <div style={{ fontSize: 18 }}>{ready ? 'ເລກຄິວຂອງທ່ານ' : 'ລໍຖ້າເອີ້ນຄິວ'}</div>
            <div data-queue style={{ fontSize: 96, lineHeight: 1, fontWeight: 700, fontFamily: NUM }}>{ticket.qnum > 0 ? String(ticket.qnum).padStart(4, '0') : ''}</div>
          </>}
        </div>
        <div className="cream" style={{ color: '#2b1a0e', borderRadius: '30px 30px 0 0', padding: '20px 20px calc(20px + env(safe-area-inset-bottom))', textAlign: 'left' }}>
          <div style={{ fontSize: 15, color: '#6b4a33', marginBottom: 14, maxHeight: 88, overflowY: 'auto', whiteSpace: 'pre-line' }}>{[].concat(ticket.bags || []).join('\n')}</div>
          <button onClick={() => restart(off ? ticket.packs : null)} style={{ ...dark, width: '100%', height: 56, borderRadius: 18, fontSize: 17 }}>{off ? 'ສັ່ງໃໝ່' : 'ສັ່ງເພີ່ມ'}</button>
        </div>
      </div>
    )
  }

  const plain = (title, text) => shell(<div className="cream" style={{ ...col, color: '#2b1a0e', textAlign: 'center' }}><div style={mid}><img src="/logo.jpg" alt="" style={{ width: 84, height: 84, borderRadius: '50%', objectFit: 'cover' }} /><h1 style={h1}>{title}</h1><div style={{ fontSize: 17, color: '#6b4a33' }}>{text}</div></div></div>)
  if (codeValid === false) return plain('ລິ້ງໝົດອາຍຸແລ້ວ', 'ກະລຸນາສະແກນ QR ຢູ່ໜ້າຮ້ານ')
  if (loading) return plain('Basic Chinese Bun', 'ກຳລັງໂຫຼດ...')
  if (!menus.length) return plain('ໂຫຼດເມນູບໍ່ໄດ້', 'ກະລຸນາກວດອິນເຕີເນັດ ແລ້ວເປີດໃໝ່')
  if (!shopOpen) return <ClosedOverlay shopInfo={shopInfo} branches={branches} subtitle="ບໍ່ຮັບ Walk-in ໃນຕອນນີ້" />

  const menu = menus.map((m, i) => ({ i, name: clean(m.lo), img: images[i], price: prices[i] || 0, left: stock[i] || 0, qty: bags[cur]?.[i] || 0 }))
  const Pic = ({ m, size, r }) => m?.img
    ? <img src={m.img} alt="" style={{ display: 'block', width: size, height: size, borderRadius: r, objectFit: 'cover' }} />
    : <span style={{ display: 'block', width: size, height: size, borderRadius: r, background: '#f6ead7' }} />

  // ─── Is it right? ───
  if (step === 'review') return shell(
    <div style={col}>
      <h1 style={{ ...h1, padding: '20px 18px 12px' }}>ຖືກຕ້ອງແລ້ວບໍ?</h1>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '3px 16px 14px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {bags.map((b, k) => (
          <div key={k} data-bag={k + 1} style={{ flex: 'none', borderRadius: 22, background: '#fff', boxShadow: '0 0 0 2px #eadccb', padding: '12px 16px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 22, fontWeight: 800 }}>ຖົງ {k + 1}</span>
              <button onClick={() => { setCur(k); setCat(0); setStep('menu') }} aria-label={`ແກ້ ຖົງ ${k + 1}`} style={{ height: 46, padding: '0 20px', borderRadius: 23, background: '#f6eee2', fontSize: 17, fontWeight: 800 }}>ແກ້</button>
            </div>
            {Object.entries(b).map(([i, q]) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10 }}>
                <Pic m={menu[i]} size={60} r={14} />
                <span style={{ flex: 1, minWidth: 0, fontSize: 18, lineHeight: 1.3, fontWeight: 600 }}>{menu[i]?.name}
                  {over.includes(i) && <span style={{ display: 'block', fontSize: 15, fontWeight: 800, color: '#b3261e' }}>{stock[i] > 0 ? `ເຫຼືອແຕ່ ${stock[i]}` : 'ໝົດແລ້ວ'}</span>}</span>
                <span style={{ fontSize: 24, fontWeight: 800 }}>×{q}</span>
              </div>
            ))}
          </div>
        ))}
        <button onClick={newBag} style={{ flex: 'none', width: '100%', height: 68, borderRadius: 22, background: '#f6eee2', fontSize: 20, fontWeight: 800 }}>+ ຖົງໃໝ່</button>
      </div>
      <div style={{ padding: '12px 16px calc(18px + env(safe-area-inset-bottom))', borderTop: '1.5px dashed #e6d8c3' }}>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', padding: '0 4px 10px' }}>
          <span style={{ fontSize: 19, fontWeight: 800 }}>ລວມ</span>
          <span style={{ fontSize: 30, lineHeight: 1.2, fontWeight: 700, fontFamily: NUM }}>{kip(total)}</span>
        </div>
        <button onClick={submitOrder} disabled={busy || over.length > 0} style={{ ...dark, width: '100%', height: 72, borderRadius: 22, fontSize: 24, opacity: busy || over.length ? 0.55 : 1 }}>{busy ? 'ກຳລັງສົ່ງ...' : 'ສັ່ງເລີຍ'}</button>
      </div>
    </div>
  )

  // ─── Menu, with the bags at the bottom ───
  const shown = menu.filter(m => CATS[cat].has(m.name)).sort((a, b) => (a.left > 0 ? 0 : 1) - (b.left > 0 ? 0 : 1) || a.i - b.i)
  const heroes = [menu.find(m => /ໝູສັບ/.test(m.name)), menu.find(m => /dark chocolate$/i.test(m.name))]
  const hot = heroes[hero], heroOn = heroes[0] && heroes[1]
  const layer = (n, away) => {
    const on = hero === n, how = on ? '.66s cubic-bezier(.22,1,.36,1) .35s' : '.5s ease-in'
    return { opacity: on ? 1 : 0, transform: on || calm ? 'none' : away, transition: calm ? 'none' : `opacity ${how}, transform ${how}` }
  }
  const btn = { height: 46, borderRadius: 13, fontSize: 16 }
  return shell(<>
    <div ref={scroller} style={{ height: '100%', overflowY: 'auto', paddingBottom: filled.length ? 190 : 30, boxSizing: 'border-box' }}>
      {heroOn ? (
        <div role="group" aria-label="ເມນູແນະນຳ"
          onPointerDown={e => { downX.current = e.clientX; touched.current = Date.now() }}
          onPointerUp={e => { if (downX.current != null && Math.abs(e.clientX - downX.current) > 40) setHero(1 - hero); downX.current = null }}
          style={{ position: 'relative', height: 286, borderRadius: '0 0 34px 34px', overflow: 'hidden', touchAction: 'pan-y', userSelect: 'none', color: hero ? '#fff8ee' : '#2b1a0e', transition: 'color .35s', boxShadow: '0 10px 22px -14px rgba(70,40,15,.6)' }}>
          <div className="cream" style={{ position: 'absolute', inset: 0 }} />
          <div className="choco" style={{ position: 'absolute', inset: 0, ...layer(1, 'none') }} />
          <div style={{ position: 'absolute', right: 8, bottom: -8, ...layer(0, 'scale(.94)') }}><img className="bob" src="/order/hand.webp" alt="" draggable="false" style={{ display: 'block', width: 186, height: 'auto' }} /></div>
          <div style={{ position: 'absolute', right: 0, bottom: -52, ...layer(1, 'scale(1.06)') }}><img className="bob" src="/order/handc.webp" alt="" draggable="false" style={{ display: 'block', width: 182, height: 'auto' }} /></div>
          <div style={{ position: 'absolute', left: 16, top: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
            <img src="/logo.jpg" alt="" style={{ width: 46, height: 46, borderRadius: '50%', objectFit: 'cover', boxShadow: '0 0 0 3px #fffaf2, 0 4px 10px rgba(70,40,15,.35)' }} />
            <div><h1 style={{ margin: 0, fontSize: 18, lineHeight: 1.3, fontWeight: 700, fontFamily: NUM }}>Basic Chinese Bun</h1><div style={{ fontSize: 14, opacity: 0.8 }}>ສັ່ງຢູ່ຮ້ານ · ສາຂາສີເມືອງ</div></div>
          </div>
          <div style={{ position: 'absolute', left: 18, top: 92, width: 190 }}>
            <div style={{ display: 'grid', fontSize: 22, lineHeight: 1.35, fontWeight: 800, fontFamily: HEAD }}>
              <span aria-hidden={hero !== 0} style={{ gridArea: '1/1', alignSelf: 'end', ...layer(0, 'translateY(16%)') }}>ສາລາເປົາໝູສັບ</span>
              <span aria-hidden={hero !== 1} style={{ gridArea: '1/1', alignSelf: 'end', ...layer(1, 'translateY(16%)') }}>ໝັນໂຖ<br />Dark Chocolate</span>
            </div>
            <div style={{ display: 'inline-grid', margin: '4px 0 12px -4px', fontSize: 26, lineHeight: 1.2, fontWeight: 700, fontFamily: NUM }}>
              {heroes.map((m, n) => <span key={n} aria-hidden={hero !== n} style={{ gridArea: '1/1', padding: '0 4px', background: `linear-gradient(transparent 62%, ${n ? '#8a5a34' : '#f3cf8f'} 62%)`, ...layer(n, 'translateY(16%)') }}>{kip(m.price)}</span>)}
            </div>
            <div><button data-hero onClick={() => change(hot.i, 1)} disabled={!hot.left} style={{ height: 48, padding: '0 22px', borderRadius: 24, fontWeight: 800, background: hero ? '#fff6eb' : '#2b1a0e', color: hero ? '#2b1a0e' : '#fff', opacity: hot.left ? 1 : 0.6, boxShadow: '0 8px 16px -8px rgba(60,35,15,.7)' }}>{hot.left ? `ໃສ່ຖົງ ${cur + 1}` : 'ໝົດ'}</button></div>
          </div>
          <div aria-hidden="true" style={{ position: 'absolute', right: 16, bottom: 14, display: 'flex', gap: 5, padding: '4px 6px', borderRadius: 99, background: 'rgba(0,0,0,.22)' }}>
            {[0, 1].map(n => <span key={n} style={{ width: hero === n ? 16 : 6, height: 6, borderRadius: 99, background: '#fff8ee', transition: 'width .3s' }} />)}
          </div>
        </div>
      ) : (
        <div className="cream" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 16 }}><img src="/logo.jpg" alt="" style={{ width: 46, height: 46, borderRadius: '50%', objectFit: 'cover' }} /><h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, fontFamily: NUM }}>Basic Chinese Bun</h1></div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10, padding: '16px 16px 0' }}>
        {CATS.map((c, k) => (
          <button key={k} onClick={() => setCat(k)} aria-pressed={cat === k} style={{ height: 96, borderRadius: 18, background: cat === k ? '#2b1a0e' : '#f6eee2', color: cat === k ? '#fff' : '#2b1a0e', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, fontSize: 15, fontWeight: 800 }}>
            <span style={{ width: 54, height: 54, borderRadius: '50%', background: cat === k ? '#fffaf2' : 'transparent', display: 'grid', placeItems: 'center' }}><img src={c.img} alt="" style={{ width: 44, height: 44, objectFit: 'contain' }} /></span>
            <span>{c.name}</span>
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '18px 18px 10px' }}>
        <h2 style={{ margin: 0, fontSize: 21, fontWeight: 800, fontFamily: HEAD }}>{CATS[cat].name}</h2>
        <span style={{ fontSize: 14, fontWeight: 600, color: '#75543f' }}>{shown.length} ລາຍການ</span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12, padding: '0 16px' }}>
        {shown.map(m => (
          <div key={m.i} data-menu={m.i} style={{ display: 'flex', flexDirection: 'column', borderRadius: 20, overflow: 'hidden', background: '#fff', boxShadow: '0 0 0 1.5px #f0e3d0, 0 12px 22px -16px rgba(70,40,15,.55)' }}>
            {m.img ? <img src={m.img} alt="" loading="lazy" style={{ display: 'block', width: '100%', aspectRatio: '1', objectFit: 'cover', filter: m.left ? 'none' : 'grayscale(1) opacity(.55)' }} /> : <div style={{ aspectRatio: '1', background: '#f6ead7' }} />}
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '10px 11px 12px' }}>
              <div style={{ fontSize: 16, lineHeight: 1.35, fontWeight: 800, flex: 1 }}>{m.name}</div>
              {m.left > 0 && <div style={{ alignSelf: 'flex-start', marginTop: 6, padding: '2px 10px', borderRadius: 99, background: '#f6ead7', color: '#6b4a33', fontSize: 13, fontWeight: 600 }}>ເຫຼືອ {m.left}</div>}
              <div style={{ margin: '6px 0 8px', fontSize: 20, lineHeight: 1.2, fontWeight: 700, fontFamily: NUM }}>{kip(m.price)}</div>
              {m.qty ? (
                <div style={{ ...btn, boxSizing: 'border-box', border: '1.5px solid #2b1a0e', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', alignItems: 'center' }}>
                  <button onClick={() => change(m.i, -1)} aria-label="ຫຼຸດ 1" style={{ height: 43, fontSize: 24, fontWeight: 600 }}>−</button>
                  <span style={{ textAlign: 'center', fontSize: 19, fontWeight: 800 }}>{m.qty}</span>
                  <button onClick={() => change(m.i, 1)} aria-label="ເພີ່ມ 1" style={{ height: 43, fontSize: 24, fontWeight: 600 }}>+</button>
                </div>
              ) : m.left
                ? <button onClick={() => change(m.i, 1)} aria-label={`ໃສ່ຖົງ ${m.name}`} style={{ ...dark, ...btn, width: '100%' }}>ໃສ່ຖົງ {cur + 1}</button>
                : <div style={{ ...btn, display: 'grid', placeItems: 'center', background: '#efe7dc', color: '#75543f', fontWeight: 800 }}>ໝົດ</div>}
            </div>
          </div>
        ))}
      </div>
    </div>

    {filled.length > 0 && (
      <div data-traybox style={{ position: 'absolute', left: 0, right: 0, bottom: 0, background: '#fff', borderRadius: '26px 26px 0 0', boxShadow: '0 -8px 26px -8px rgba(40,22,10,.35)', padding: '6px 0 calc(16px + env(safe-area-inset-bottom))' }}>
        <div style={{ display: 'flex', gap: 10, paddingRight: 16 }}>
          <div ref={trayRef} className="tray" style={{ flex: '0 1 auto', minWidth: 0 }}>
            <div style={{ display: 'flex', gap: 10, width: 'max-content', padding: '7px 0 0 16px' }}>
              {bags.map((b, k) => (
                <button key={k} data-tab={k + 1} onClick={() => setCur(k)} aria-pressed={k === cur} style={{ display: 'flex', alignItems: 'center', gap: 8, height: 62, boxSizing: 'border-box', padding: '0 10px 0 14px', borderRadius: 18, background: '#fff', border: k === cur ? '3px solid #2b1a0e' : '2px solid #eadccb' }}>
                  <span style={{ fontSize: 17, fontWeight: 800, paddingRight: 2 }}>ຖົງ {k + 1}</span>
                  {Object.entries(b).map(([i, q]) => (
                    <span key={i} style={{ position: 'relative' }}><Pic m={menu[i]} size={42} r={11} />
                      {q > 1 && <span style={{ position: 'absolute', right: -4, top: -6, minWidth: 21, height: 21, boxSizing: 'border-box', padding: '0 4px', borderRadius: 11, background: '#5c3a20', color: '#fff', fontSize: 13, lineHeight: '21px', fontWeight: 800 }}>{q}</span>}</span>
                  ))}
                  {!sum(b) && <span style={{ width: 42, height: 42, boxSizing: 'border-box', borderRadius: 11, border: '2px dashed #cdb596' }} />}
                </button>
              ))}
            </div>
          </div>
          {bags.every(b => sum(b) > 0) && <button onClick={newBag} style={{ flex: 'none', marginTop: 7, height: 62, padding: '0 16px', borderRadius: 18, background: '#f6eee2', fontSize: 17, fontWeight: 800 }}>+ ຖົງໃໝ່</button>}
        </div>
        <div style={{ padding: '12px 16px 0' }}>
          <button data-next onClick={() => { setBags(filled); setCur(0); setStep('review') }} style={{ ...dark, width: '100%', height: 60, borderRadius: 20, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 20px', fontSize: 20 }}><span>ຕໍ່ໄປ</span><span>{kip(total)}</span></button>
        </div>
      </div>
    )}
  </>)
}
