'use client'

import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../../lib/supabase'
import ContactSection from '../../components/ContactSection'
import ClosedOverlay from '../../components/ClosedOverlay'
import { laoQrImage } from '../../lib/laoQr'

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

// Two unpaid bills with the same total cannot be told apart when the money
// arrives, so the later one is made a little cheaper, 10 kip at a time. Run
// after the bill is written: phones that send in the same moment only see
// each other then, and the lowest queue number keeps its price.
async function settleAmount(bill) {
  let { total, discount } = bill
  try {
    for (let clean = 0, n = 0; clean < 2 && n < 8; n++) {
      if (n) await pause(350)
      const since = new Date(Date.now() - 10 * 60 * 1000).toISOString()
      const { data, error } = await supabase.from('orders').select('qnum,total')
        .eq('type', 'walkin').eq('paid', false).eq('cancelled', false).lt('qnum', bill.qnum).gte('created_at', since)
      if (error) break
      const used = data.map(o => o.total)
      const same = used.filter(x => x === total).length
      if (!same) { clean++; continue }
      clean = 0
      let off = same * 10
      while (used.includes(total - off)) off += 10
      if (total - off < 1000) break
      const { data: ok } = await supabase.from('orders')
        .update({ total: total - off, discount: discount + off, discount_reason: 'ຍອດບໍ່ໃຫ້ຊ້ຳກັນ' })
        .eq('id', bill.id).eq('paid', false).select('id')
      if (!ok?.length) break
      total -= off; discount += off
    }
  } catch (_) {}
  return { total, discount }
}

// The payment tablet is split into screens 1-4. Each unpaid bill holds one, so
// the customer is told "screen 2" instead of hunting for a queue number. Kept
// in bag_type, a column the shop never used. Lowest queue number wins a clash.
const SCREENS = [1, 2, 3, 4]
const SCREEN_LIFE = 10 * 60 * 1000
async function takeScreen(bill, screen, fresh) {
  try {
    for (let n = 0; n < 6; n++) {
      if (n) await pause(350)
      const { data, error } = await supabase.from('orders').select('qnum,bag_type')
        .eq('type', 'walkin').eq('paid', false).eq('cancelled', false).neq('id', bill.id)
        .gte('created_at', new Date(Date.now() - SCREEN_LIFE).toISOString())
      if (error) return screen
      const lost = screen && data.some(o => o.bag_type === screen && o.qnum < bill.qnum)
      if (screen && !lost) { if (n) return screen; if (!fresh) return screen; continue }
      const free = SCREENS.filter(s => !data.some(o => o.bag_type === s))
      // Phones sending in the same moment each skip one place per earlier bill.
      const ahead = fresh ? data.filter(o => !o.bag_type && o.qnum < bill.qnum).length : 0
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

// Allocated by the database, not here. Reading the counter, adding one and
// writing it back hands two customers the same queue number whenever two
// orders are taken at the same moment — a second till, or the /order kiosk
// and the counter together. next_qnum does the increment under a row lock.
async function nextWalkinQnum() {
  const { data, error } = await supabase.rpc('next_qnum', { p_key: 'next_queue_walkin' })
  if (error || data == null) throw new Error('ອອກເລກຄິວບໍ່ໄດ້: ' + (error?.message || 'no value'))
  return data
}

const EMOJIS = ['🥟','🍫','🍵','🧁','🍞','🥐','🍮']

const QUICK_BAGS = [
  { id: 'single',  icon: '🛍',     label: 'ຖົງດຽວ',       desc: 'ທຸກຢ່າງໃນ 1 ຖົງ' },
  { id: 'bytype',  icon: '🛍🛍',   label: 'ແຍກຕາມເມນູ',   desc: 'ແຕ່ລະເມນູ 1 ຖົງ' },
  { id: 'each',    icon: '🛍🛍🛍', label: 'ແຍກທຸກກ້ອນ',   desc: '1 ກ້ອນ 1 ຖົງ' },
]

export default function OrderPage() {
  const [step, setStep] = useState(1)
  const [menus, setMenus] = useState([])
  const [prices, setPrices] = useState([])
  const [stock, setStock] = useState([])
  // alias for clarity
  const stockShop = stock
  const [shopOpen, setShopOpen] = useState(true) // walkinOn flag
  const [walkinCode, setWalkinCode] = useState('')
  const [codeValid, setCodeValid] = useState(null) // null=checking, true=ok, false=blocked
  const [images, setImages] = useState({})
  const [qrImage, setQrImage] = useState(null)
  const [selected, setSelected] = useState({})
  const [bagPacks, setBagPacks] = useState([{}])
  const [packToast, setPackToast] = useState(null)
  const [expandedBags, setExpandedBags] = useState(new Set())
  const [qnum, setQnum] = useState(null)
  const [isOnline, setIsOnline] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [shopInfo, setShopInfo] = useState({ name: 'Basic Chinese Bun' })
  const [branches, setBranches] = useState([])
  const [loading, setLoading] = useState(true)
  const [bagMode, setBagMode] = useState('items')
  const [ticket, setTicket] = useState(null) // the order just sent: id, amount, items, state
  const [payQr, setPayQr] = useState(null)

  // A refresh, or coming back from the bank app, must not lose the queue number.
  useEffect(() => {
    const t = load(TICKET_KEY)
    if (t?.id && Date.now() - t.at < TICKET_LIFE) { setTicket(t); setQnum(t.qnum); setStep(4); return }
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

  useEffect(() => {
    if (!ticket) { setPayQr(null); return }
    laoQrImage(ticket.total).then(setPayQr).catch(() => setPayQr(null))
  }, [ticket?.id, ticket?.total])

  // Follow this one order until it is handed over. One tiny row, only while
  // the page is on screen, so it costs the database next to nothing.
  useEffect(() => {
    if (!ticket?.id || !supabase || ['done', 'cancelled'].includes(ticket.state)) return
    let stop = false
    const check = async () => {
      if (document.hidden) return
      const { data } = await supabase.from('orders').select('paid,status,done,cancelled,total').eq('id', ticket.id).maybeSingle()
      if (stop || !data) return
      const state = data.cancelled || data.status === 'rejected' ? 'cancelled' : data.done ? 'done' : data.paid ? 'paid' : 'wait'
      let screen = ticket.screen || null
      if (state === 'wait') screen = Date.now() - ticket.at < SCREEN_LIFE ? await takeScreen(ticket, screen, false) : null
      if (stop || (state === ticket.state && data.total === ticket.total && screen === (ticket.screen || null))) return
      if (state === 'done') navigator.vibrate?.([300, 150, 300])
      const next = { ...ticket, state, screen, total: data.total }
      setTicket(next)
      store(TICKET_KEY, next)
    }
    check()
    const timer = setInterval(check, 5000)
    document.addEventListener('visibilitychange', check)
    return () => { stop = true; clearInterval(timer); document.removeEventListener('visibilitychange', check) }
  }, [ticket])

  // Load shop data
  useEffect(() => {
    if (!supabase) { setLoading(false); return }
    loadShopData()
    const timer = setTimeout(() => setLoading(false), 6000)
    const channel = supabase
      .channel('shop-walkin-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_config' }, () => loadShopData())
      .subscribe()
    return () => { supabase.removeChannel(channel); clearTimeout(timer) }
  }, [])

  // Online/offline detection
  useEffect(() => {
    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  function applyCfg(cfg) {
    setMenus(cfg.menus ? JSON.parse(cfg.menus) : [
      { lo: 'ຊາລາເປົາໝູສັບ', en: 'Pork Steamed Bun' },
      { lo: 'ໝັນໂຖ Dark Chocolate', en: 'Dark Choc Mantou' },
      { lo: 'ໝັນໂຖ Matcha', en: 'Matcha Mantou' },
      { lo: 'ເມນູ 4', en: 'Menu 4' },
      { lo: 'ເມນູ 5', en: 'Menu 5' },
      { lo: 'ເມນູ 6', en: 'Menu 6' },
      { lo: 'ເມນູ 7', en: 'Menu 7' },
    ])
    setPrices(cfg.prices ? JSON.parse(cfg.prices) : [15000,15000,15000,15000,15000,15000,15000])
    setStock(cfg.stock_shop ? JSON.parse(cfg.stock_shop) : [0,0,0,0,0,0,0])
    setImages(cfg.menu_images ? JSON.parse(cfg.menu_images) : {})
    setQrImage(cfg.qr_image || null)
    setShopInfo(cfg.shop_info ? JSON.parse(cfg.shop_info) : { name: 'Basic Chinese Bun' })
    if (cfg.branches) setBranches(JSON.parse(cfg.branches))
    if (cfg.settings) {
      const s = JSON.parse(cfg.settings)
      setShopOpen(s.walkinOn !== false)
    }
    const code = cfg.walkin_code || ''
    setWalkinCode(code)
    if (code) {
      const urlCode = new URLSearchParams(window.location.search).get('c') || ''
      setCodeValid(urlCode.toUpperCase() === code.toUpperCase())
    } else {
      setCodeValid(true) // no code set = open access
    }
  }

  async function loadShopData() {
    // Load from cache instantly — avoids blank screen when Supabase is slow/sleeping
    try {
      const raw = localStorage.getItem('bcb-shop-config')
      if (raw) { applyCfg(JSON.parse(raw)); setLoading(false) }
    } catch (_) {}
    try {
      if (!supabase) return
      const { data, error } = await supabase.from('shop_config').select('*')
      if (error) throw error
      const cfg = {}
      data.forEach(row => { cfg[row.key] = row.value })
      try { localStorage.setItem('bcb-shop-config', JSON.stringify(cfg)) } catch (_) {}
      applyCfg(cfg)
    } catch (e) {
      console.error('loadShopData error:', e)
    } finally {
      setLoading(false)
    }
  }

  // In bags mode, derive selected totals from bagPacks
  const effectiveSelected = bagMode === 'bags'
    ? bagPacks.reduce((acc, bag) => {
        Object.entries(bag).forEach(([idx, qty]) => {
          if (qty > 0) acc[idx] = (acc[idx] || 0) + qty
        })
        return acc
      }, {})
    : selected

  const totalItems = Object.values(effectiveSelected).reduce((s, q) => s + q, 0)
  const totalPrice = Object.entries(effectiveSelected).reduce((s, [i, q]) => s + (prices[+i] || 0) * q, 0)

  function selectMenu(i) {
    if ((stock[i] || 0) === 0) return
    if (!selected[i]) {
      setSelected(prev => ({ ...prev, [i]: 1 }))
    }
  }

  function changeQty(e, i, d) {
    e.stopPropagation()
    const cur = selected[i] || 0
    const max = stock[i] || 0
    const next = Math.max(0, Math.min(max, cur + d))
    setSelected(prev => {
      const n = { ...prev }
      if (next === 0) delete n[i]
      else n[i] = next
      return n
    })
  }

  function showPackToast(msg) {
    setPackToast(msg)
    setTimeout(() => setPackToast(null), 2000)
  }

  function addItemToBag(n, idx) {
    if (bagMode === 'bags') {
      const totalPackedForItem = bagPacks.reduce((s, b) => s + (b[+idx] || 0), 0)
      if (totalPackedForItem >= (stock[+idx] || 0)) {
        showPackToast('ໝົດ · Out of stock')
        return
      }
    } else {
      const itemOrdered = selected[idx] || 0
      const itemPackedTotal = bagPacks.reduce((s, b) => s + (b[idx] || 0), 0)
      if (itemPackedTotal >= itemOrdered) {
        showPackToast('ຄົບແລ້ວ · Order limit reached')
        return
      }
    }
    setBagPacks(prev => {
      const a = prev.map(b => ({ ...b }))
      a[n] = { ...a[n], [idx]: (a[n][idx] || 0) + 1 }
      return a
    })
  }

  function removeItemFromBag(n, idx) {
    setBagPacks(prev => {
      const a = prev.map(b => ({ ...b }))
      const cur = a[n][idx] || 0
      if (cur <= 1) delete a[n][idx]
      else a[n][idx] = cur - 1
      return a
    })
  }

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
    const t = { id: bill.id, qnum: bill.qnum, total: paid.total, off: paid.discount, state: 'wait', screen, at: att.at, items: att.items, bags: att.bags }
    store(TICKET_KEY, t)
    store(ATTEMPT_KEY, null)
    setTicket(t)
    setQnum(t.qnum)
    setStep(4)
  }

  async function submitOrder() {
    if (bagPacks.every(b => !Object.keys(b).length)) return
    setSubmitting(true)
    try {
      const key = JSON.stringify(bagPacks) + JSON.stringify(effectiveSelected)
      const old = load(ATTEMPT_KEY)
      if (old?.row) {
        const bill = await within(8000, findBill(old))
        if (bill || old.key === key) { await send(old, bill); return }
        store(ATTEMPT_KEY, null)
        await giveBack(old)
      }
      const nextQ = await nextWalkinQnum()

      const items = Object.entries(effectiveSelected).map(([i, qty]) => ({
        menuIdx: +i,
        name: menus[+i]?.lo || '',
        qty,
        price: prices[+i] || 0,
        sub: (prices[+i] || 0) * qty,
      }))
      // Anything ordered but never put in a bag would otherwise appear on no
      // packing list at all, so the kitchen packs short. Show the remainder.
      const bagged = bagPacks.reduce((acc, bag) => {
        Object.entries(bag).forEach(([idx, qty]) => { if (qty > 0) acc[idx] = (acc[idx] || 0) + qty })
        return acc
      }, {})
      const leftover = Object.entries(effectiveSelected)
        .map(([i, q]) => [i, q - (bagged[i] || 0)])
        .filter(([, short]) => short > 0)
        .map(([i, short]) => `${menus[+i]?.lo || ''} ×${short}`)
        .join(', ')
      const groups = bagPacks.map(bagText).filter(Boolean).map((t, i) => `ຖົງ ${i + 1}: ${t}`)
      if (leftover) groups.push(`⚠️ ຍັງບໍ່ໄດ້ແຍກຖົງ: ${leftover}`)
      const packingLabel = groups.join(' | ')

      // Take the buns off the shelf before writing the order, and let the
      // database decide. The stock this page is showing was read when it
      // loaded; with a queue at the counter it is out of date by the time
      // anyone taps, so several people could each be told the last three were
      // still there. take_stock checks under a row lock and refuses the whole
      // order rather than handing out buns that are already gone.
      const { data: taken, error: takeErr } = await supabase.rpc('take_stock', {
        p_key: 'stock_shop', p_deltas: effectiveSelected,
      })
      if (takeErr) throw takeErr
      if (!taken?.ok) {
        if (Array.isArray(taken?.stock)) setStock(taken.stock)
        const soldOut = Object.entries(taken?.short || {})
          .map(([i, left]) => `${menus[+i]?.lo || ''} (ເຫຼືອ ${left})`)
          .join('\n')
        alert(`ຂໍອະໄພ ເມນູນີ້ຫາກໍ່ໝົດພໍດີ:\n${soldOut}\n\nກະລຸນາເລືອກໃໝ່`)
        setStep(2)
        return
      }
      if (Array.isArray(taken.stock)) setStock(taken.stock)

      const att = {
        key, at: Date.now(), deltas: effectiveSelected, bags: groups.join(' / '),
        items: items.map(({ name, qty }) => ({ name, qty })),
        row: {
          qnum: nextQ,
          type: 'walkin',
          status: 'pending',
          items: JSON.stringify(items),
          total: totalPrice,
          bag_type: null,
          bag_label: packingLabel,
          done: false,
          cancelled: false,
        },
      }
      store(ATTEMPT_KEY, att)
      await send(att, null)
    } catch (e) {
      console.error('submitOrder error:', e)
      alert(/fetch|network|load failed/i.test(e.message || '')
        ? 'ເນັດຂັດຂ້ອງ ຍັງບໍ່ຮູ້ວ່າສົ່ງໄດ້ບໍ\nກະລຸນາກົດສົ່ງອີກຄັ້ງ ລະບົບຈະບໍ່ສ້າງບິນຊ້ຳ'
        : '❌ ເກີດບັນຫາ: ' + (e.message || 'unknown'))
    } finally {
      setSubmitting(false)
    }
  }

  function resetOrder() {
    if (ticket?.state === 'wait' && !window.confirm(`ຄິວ ${String(ticket.qnum).padStart(4, '0')} ຍັງບໍ່ຈ່າຍ. ຈະສັ່ງໃໝ່ບໍ?`)) return
    store(TICKET_KEY, null)
    setTicket(null)
    setSelected({})
    setBagPacks([{}])
    setQnum(null)
    setStep(1)
  }

  function handleQuickBag(id) {
    if (id === 'single') {
      const bag = {}
      Object.entries(selected).forEach(([idx, qty]) => { bag[idx] = qty })
      setBagPacks([bag])
    } else if (id === 'bytype') {
      const packs = Object.entries(selected).map(([idx, qty]) => ({ [idx]: qty }))
      setBagPacks(packs.length ? packs : [{}])
    } else {
      const packs = []
      Object.entries(selected).forEach(([idx, qty]) => {
        for (let i = 0; i < qty; i++) packs.push({ [idx]: 1 })
      })
      setBagPacks(packs.length ? packs : [{}])
    }
    setStep(3)
  }

  function bagText(bag) {
    return Object.entries(bag)
      .filter(([, qty]) => qty > 0)
      .map(([idx, qty]) => `${menus[+idx]?.lo || ''} ×${qty}`)
      .join(', ')
  }

  const totalOrdered = Object.values(selected).reduce((s, v) => s + v, 0)
  const totalPacked = bagPacks.reduce((s, bag) => s + Object.values(bag).reduce((ss, v) => ss + v, 0), 0)

  const bagLabel = bagPacks
    .map(bagText)
    .filter(Boolean)
    .map((t, i) => `ຖົງ ${i + 1}: ${t}`)
    .join(' / ')
  const selectedItems = Object.entries(effectiveSelected).map(([i, qty]) => ({
    name: menus[+i]?.lo || '',
    qty,
    sub: (prices[+i] || 0) * qty,
  }))

  if (codeValid === false && step !== 4) return (
    <div className="min-h-dvh flex flex-col items-center justify-center px-6" style={{ background: '#3d1f0a' }}>
      <div className="text-center flex flex-col items-center gap-4">
        <div className="text-5xl">🔐</div>
        <div className="font-serif text-2xl font-black" style={{ color: '#fdf6ee' }}>ລິ້ງໝົດອາຍຸແລ້ວ</div>
        <div className="text-sm font-bold text-center max-w-xs" style={{ color: 'rgba(253,246,238,0.65)' }}>
          ກະລຸນາໃຊ້ QR Code ທີ່ຢູ່ໜ້າຮ້ານ<br />ຫຼືຕິດຕໍ່ Staff ເພື່ອຂໍລິ້ງໃໝ່
        </div>
        <div className="text-xs font-bold px-4 py-2 rounded-full" style={{ background: 'rgba(255,255,255,0.08)', color: 'rgba(253,246,238,0.4)' }}>
          Link expired · Please use in-store QR
        </div>
      </div>
    </div>
  )

  if (loading) return (
    <div className="min-h-dvh flex flex-col items-center justify-center" style={{ background: '#3d1f0a' }}>
      <div className="flex flex-col items-center gap-6">
        <div className="w-16 h-16 rounded-full border-4 animate-spin"
          style={{ borderColor: 'rgba(253,246,238,0.15)', borderTopColor: '#fdf6ee' }} />
        <div className="text-center">
          <div className="flex items-center gap-2 justify-center">
            <img src="/logo.jpg" alt="logo" className="w-7 h-7 rounded-full object-cover" />
            <span className="font-serif text-xl font-black" style={{ color: '#fdf6ee' }}>Basic Chinese Bun</span>
          </div>
          <div className="text-sm font-bold mt-2" style={{ color: 'rgba(253,246,238,0.5)' }}>ກຳລັງໂຫຼດ...</div>
        </div>
      </div>
    </div>
  )

  if (!supabase) return (
    <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--cream)' }}>
      <div className="text-sm font-bold text-center px-6" style={{ color: 'var(--brown)' }}>
        ບໍ່ສາມາດເຊື່ອມຕໍ່ຖານຂໍ້ມູນໄດ້<br/>ກະລຸນາລອງໃໝ່ອີກຄັ້ງ
      </div>
    </div>
  )

  return (
    <div
      className={`flex flex-col${step !== 3 ? ' overflow-hidden h-dvh' : ' min-h-dvh'}`}
      style={{ background: 'var(--cream)' }}
    >
      {/* Offline banner */}
      {!isOnline && (
        <div className="bg-red-700 text-white text-center py-2 text-sm font-black">
          ⚠ ບໍ່ມີອິນເຕີເນັດ · Offline
        </div>
      )}
      {/* Closed overlay — covers entire screen when walk-in is OFF */}
      {!shopOpen && step !== 4 && (
        <ClosedOverlay
          shopInfo={shopInfo}
          branches={branches}
          subtitle="ບໍ່ຮັບ Walk-in ໃນຕອນນີ້"
        />
      )}

      {/* ─── STEP 1: Menu ─── */}
      {step === 1 && (
        <>
          <div className="sticky top-0 z-10 relative text-center py-4" style={{ background: 'var(--brown)' }}>
            <div className="font-serif text-xl font-black" style={{ color: 'var(--cream)' }}>
              {shopInfo.name}
            </div>
            <div className="text-xs mt-1 tracking-widest uppercase" style={{ color: 'rgba(253,246,238,0.55)' }}>
              ເລືອກເມນູ · Walk-in
            </div>
            <a href="/contact"
              className="absolute right-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center active:scale-95 transition-all"
              style={{ background: 'rgba(253,246,238,0.15)', color: 'var(--cream)' }}>
              <svg viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
                <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/>
              </svg>
            </a>
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            {/* Mode toggle */}
            <div className="flex gap-1.5 mb-4 rounded-2xl p-1.5" style={{ background: 'var(--cream2)', border: '2px solid #e8d5c0' }}>
              {[
                { id: 'items', label: '🛒 ເລືອກເມນູກ່ອນ' },
                { id: 'bags', label: '🛍 ຈັດຖົງກ່ອນ' },
              ].map(m => (
                <button key={m.id}
                  onClick={() => { setBagMode(m.id); if (m.id === 'bags') { setSelected({}); setBagPacks([{}]) } }}
                  className="flex-1 py-2 rounded-xl text-xs font-black transition-all"
                  style={{
                    background: bagMode === m.id ? 'var(--brown)' : 'transparent',
                    color: bagMode === m.id ? 'var(--cream)' : 'var(--gray3)',
                  }}>
                  {m.label}
                </button>
              ))}
            </div>

            {bagMode === 'bags' ? (
              <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
                <div className="text-5xl mb-4">🛍</div>
                <div className="font-black text-base mb-2" style={{ color: 'var(--brown)' }}>ຈັດຖົງໂດຍກົງ</div>
                <div className="text-sm font-bold leading-relaxed" style={{ color: 'var(--gray3)' }}>
                  ທ່ານຈະໃສ່ສິນຄ້າໃນແຕ່ລະຖົງໄດ້ທັນທີ<br/>
                  ໂດຍບໍ່ຈຳເປັນຕ້ອງເລືອກຈຳນວນລວມກ່ອນ
                </div>
              </div>
            ) : (
              <>
                <div className="text-center text-xs font-black tracking-widest uppercase mb-4" style={{ color: 'var(--gray3)' }}>
                  ແຕະເພື່ອເລືອກ · Tap to select
                </div>
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                  {menus.map((_, i) => i).sort((a, b) => ((stock[a]||0) === 0 ? 1 : 0) - ((stock[b]||0) === 0 ? 1 : 0)).map((i, pos) => {
                    const m = menus[i]
                    const qty = selected[i] || 0
                    const s = stock[i] || 0
                    const isOut = s === 0
                    const isSel = qty > 0
                    const img = images[i]
                    const isLastLoneMobile = menus.length % 2 === 1 && pos === menus.length - 1
                    const isLastLoneMd = menus.length % 3 === 1 && pos === menus.length - 1
                    let loneClass = ''
                    if (isLastLoneMobile) loneClass += ' col-span-2 w-1/2 mx-auto'
                    if (isLastLoneMobile || isLastLoneMd) loneClass += ' md:col-span-1 md:w-full md:mx-0'
                    if (isLastLoneMd) loneClass += ' md:col-start-2'
                    if (isLastLoneMobile || isLastLoneMd) loneClass += ' lg:col-start-auto'
                    return (
                      <div
                        key={i}
                        onClick={() => selectMenu(i)}
                        className={`rounded-2xl overflow-hidden cursor-pointer border-2 transition-all relative ${
                          isOut ? 'opacity-50 cursor-not-allowed border-[#e8d5c0]' :
                          isSel ? 'border-[#3d1f0a] shadow-[0_0_0_2px_#3d1f0a]' : 'border-[#e8d5c0]'
                        }${loneClass}`}
                        style={{ background: 'var(--warm-white)' }}
                      >
                        {/* Image */}
                        <div className="aspect-square relative overflow-hidden" style={{ background: 'var(--cream2)' }}>
                          {img ? (
                            <img src={img} alt={m.lo} className="w-full h-full object-cover" loading="lazy" />
                          ) : (
                            <div className="absolute inset-0 flex items-center justify-center text-4xl">
                              {EMOJIS[i] || '🍱'}
                            </div>
                          )}
                          {isOut && (
                            <div className="absolute inset-0 flex items-center justify-center" style={{ background: 'rgba(61,31,10,0.55)' }}>
                              <span className="text-white font-black text-sm px-2 py-1 rounded-lg" style={{ background: 'rgba(185,28,28,0.9)' }}>
                                ໝົດ
                              </span>
                            </div>
                          )}
                          {isSel && (
                            <div className="absolute top-2 right-2 w-6 h-6 rounded-full flex items-center justify-center text-xs font-black" style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
                              {qty}
                            </div>
                          )}
                        </div>

                        {/* Info */}
                        <div className="p-2">
                          <div className="text-sm font-black leading-tight" style={{ color: 'var(--brown)' }}>{m.lo}</div>
                          <div className="text-sm font-black mt-1" style={{ color: 'var(--brown2)' }}>
                            {isOut ? 'ໝົດ' : `${(prices[i] || 0).toLocaleString()} ກີບ`}
                          </div>
                          {!isOut && (
                            <div className="text-xs mt-0.5 font-bold" style={{ color: s <= 5 ? '#dc2626' : 'var(--gray3)' }}>
                              ເຫຼືອ {s} ກ້ອນ{s <= 5 ? ' ⚠' : ''}
                            </div>
                          )}
                        </div>

                        {/* Qty row */}
                        {isSel && (
                          <div className="flex items-center justify-between px-2 py-2 border-t border-[#e8d5c0]" style={{ background: 'var(--cream2)' }} onClick={e => e.stopPropagation()}>
                            <button onClick={e => changeQty(e, i, -1)} className="w-8 h-8 rounded-full border-2 border-[#3d1f0a] flex items-center justify-center text-lg font-black" style={{ background: 'var(--warm-white)', color: 'var(--brown)' }}>−</button>
                            <span className="font-black text-base" style={{ color: 'var(--brown)' }}>{qty}</span>
                            <button onClick={e => changeQty(e, i, 1)} className="w-8 h-8 rounded-full border-2 border-[#3d1f0a] flex items-center justify-center text-lg font-black" style={{ background: 'var(--warm-white)', color: 'var(--brown)' }}>+</button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </div>

          <div className="p-4 border-t-2 border-[#e8d5c0]" style={{ background: 'var(--warm-white)' }}>
            {bagMode === 'items' && totalItems > 0 && (
              <div className="flex items-center justify-between mb-3 px-1">
                <span className="text-sm font-black" style={{ color: 'var(--brown)' }}>
                  🛍 {totalItems} ກ້ອນ
                </span>
                <span className="text-sm font-black" style={{ color: 'var(--brown)' }}>
                  {totalPrice.toLocaleString()} ກີບ
                </span>
              </div>
            )}
            <button
              className="btn-primary"
              disabled={bagMode === 'items' && totalItems === 0}
              onClick={() => setStep(2)}
            >
              {bagMode === 'bags' ? 'ຈັດຖົງ →' : 'ຕໍ່ໄປ · Next →'}
            </button>
          </div>
        </>
      )}

      {/* ─── STEP 2: Bag ─── */}
      {step === 2 && (
        <>
          {/* Pack toast */}
          {packToast && (
            <div className="fixed top-5 left-1/2 -translate-x-1/2 z-50 px-6 py-3 rounded-full text-base font-black text-white shadow-xl pointer-events-none"
              style={{ background: 'var(--brown)' }}>
              {packToast}
            </div>
          )}

          {/* Header */}
          <div className="text-center px-4 py-4" style={{ background: 'var(--brown)', flexShrink: 0 }}>
            <div className="font-serif text-2xl font-black" style={{ color: 'var(--cream)' }}>ເລືອກຖົງເຈ້ຍ</div>
            <div className="text-xs mt-1 tracking-widest uppercase" style={{ color: 'rgba(253,246,238,0.55)' }}>Paper Bag Selection</div>
          </div>

          {/* Scrollable body */}
          <div className="flex-1 overflow-y-auto px-4 pt-4 pb-4" style={{ minHeight: 0 }}>

            {/* ── Quick Select (items mode only) ── */}
            {bagMode === 'items' && (
              <>
                <div className="text-xs font-black tracking-widest uppercase mb-3" style={{ color: 'var(--gray3)' }}>
                  ⚡ ເລືອກດ່ວນ · Quick Select
                </div>
                <div className="grid grid-cols-3 gap-3 mb-5">
                  {QUICK_BAGS.map(opt => (
                    <button key={opt.id} onClick={() => handleQuickBag(opt.id)}
                      className="rounded-2xl p-4 text-center active:scale-95 transition-all"
                      style={{ background: 'var(--warm-white)', border: '2px solid #e8d5c0', boxShadow: '0 2px 8px rgba(61,31,10,0.08)' }}>
                      <div className="text-3xl mb-2">{opt.icon}</div>
                      <div className="font-black text-sm leading-tight" style={{ color: 'var(--brown)' }}>{opt.label}</div>
                      <div className="text-xs font-bold mt-1" style={{ color: 'var(--gray3)' }}>{opt.desc}</div>
                    </button>
                  ))}
                </div>

                {/* ── Divider ── */}
                <div className="flex items-center gap-3 mb-4">
                  <div className="flex-1 border-t-2 border-[#e8d5c0]" />
                  <span className="text-xs font-black tracking-widest px-2" style={{ color: 'var(--gray3)' }}>ຫຼື ຈັດເອງ · OR PACK CUSTOM</span>
                  <div className="flex-1 border-t-2 border-[#e8d5c0]" />
                </div>

                {/* ── Progress tracker ── */}
                <div className="rounded-2xl px-4 py-3 mb-4 flex items-center gap-4"
                  style={{ background: 'var(--cream2)', border: '2px solid #e8d5c0' }}>
                  <div className="flex-1">
                    <div className="flex justify-between text-xs font-black mb-2" style={{ color: 'var(--brown)' }}>
                      <span>ຈັດແລ້ວ · Packed</span>
                      <span>{totalPacked} / {totalOrdered}</span>
                    </div>
                    <div className="h-3 rounded-full overflow-hidden" style={{ background: '#e8d5c0' }}>
                      <div className="h-full rounded-full transition-all duration-300"
                        style={{
                          width: totalOrdered > 0 ? `${Math.min(100, (totalPacked / totalOrdered) * 100)}%` : '0%',
                          background: totalPacked >= totalOrdered && totalOrdered > 0 ? '#16a34a' : 'var(--brown)',
                        }} />
                    </div>
                  </div>
                  <div className="flex-shrink-0 text-center w-14">
                    <div className="font-black text-3xl leading-none"
                      style={{ color: totalPacked >= totalOrdered && totalOrdered > 0 ? '#16a34a' : 'var(--brown)' }}>
                      {totalOrdered - totalPacked}
                    </div>
                    <div className="text-xs font-bold mt-0.5" style={{ color: 'var(--gray3)' }}>ເຫຼືອ</div>
                  </div>
                </div>
              </>
            )}

            {/* Bags mode hint */}
            {bagMode === 'bags' && (
              <div className="rounded-2xl px-4 py-3 mb-4 text-center"
                style={{ background: 'var(--cream2)', border: '2px solid #e8d5c0' }}>
                <div className="text-xs font-black" style={{ color: 'var(--brown)' }}>
                  🛍 ຈັດຖົງໂດຍກົງ — ແຕະສິນຄ້າເພື່ອໃສ່ຖົງ
                </div>
                <div className="text-xs font-bold mt-1" style={{ color: 'var(--gray3)' }}>
                  ແຕະຊິບໃນຖົງ = ລຶບ 1 ກ້ອນ
                </div>
              </div>
            )}

            {/* ── Custom Bag Cards ── */}
            <div className="flex flex-col gap-4">
              {bagPacks.map((bag, n) => {
                const filled = Object.values(bag).some(v => v > 0)
                return (
                  <div key={n} className="rounded-2xl overflow-hidden"
                    style={{
                      border: `2px solid ${filled ? 'var(--brown)' : '#e8d5c0'}`,
                      background: 'var(--warm-white)',
                      boxShadow: '0 2px 12px rgba(61,31,10,0.07)',
                    }}>

                    {/* Bag header */}
                    <div className="flex items-start gap-3 px-5 py-3"
                      style={{ background: filled ? 'var(--cream2)' : 'var(--warm-white)' }}>
                      <div className="flex-shrink-0 w-10 h-10 rounded-xl flex items-center justify-center font-black text-lg mt-0.5"
                        style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
                        {n + 1}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="font-black text-base" style={{ color: 'var(--brown)' }}>ຖົງທີ {n + 1}</div>
                        {filled ? (
                          <div className="flex flex-wrap gap-1.5 mt-1.5">
                            {Object.entries(bag).filter(([, qty]) => qty > 0).map(([idx, qty]) => (
                              bagMode === 'bags' ? (
                                <button key={idx}
                                  onClick={() => removeItemFromBag(n, +idx)}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-black active:scale-95 transition-all"
                                  style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
                                  {menus[+idx]?.lo} ×{qty} <span className="opacity-60">−</span>
                                </button>
                              ) : (
                                <span key={idx} className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-black"
                                  style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
                                  {menus[+idx]?.lo} ×{qty}
                                </span>
                              )
                            ))}
                          </div>
                        ) : (
                          <div className="text-sm font-bold mt-0.5" style={{ color: '#c9b9a8' }}>
                            ຍັງຫວ່າງ — ແຕະລາຍການຂ້າງລຸ່ມ
                          </div>
                        )}
                      </div>
                      {filled && (
                        <button
                          onClick={() => setBagPacks(prev => { const a = prev.map(b => ({ ...b })); a[n] = {}; return a })}
                          className="w-9 h-9 rounded-full flex items-center justify-center text-sm font-black flex-shrink-0 mt-0.5"
                          style={{ border: '2px solid #fca5a5', color: '#ef4444', background: '#fff5f5' }}>
                          ✕
                        </button>
                      )}
                    </div>

                    {/* Item buttons */}
                    <div className="flex flex-wrap gap-3 px-5 py-4 border-t border-[#e8d5c0]">
                      {bagMode === 'bags' ? (
                        // Bags mode: show all menus, limited only by stock
                        menus.map((m, i) => {
                          const img = images[i]
                          const s = stock[i] || 0
                          const isOut = s === 0
                          const totalPackedForItem = bagPacks.reduce((ss, b) => ss + (b[i] || 0), 0)
                          const isDisabled = isOut || totalPackedForItem >= s
                          const qtyInThisBag = bag[i] || 0
                          return (
                            <button key={i}
                              disabled={isDisabled}
                              onClick={() => addItemToBag(n, i)}
                              className={`flex items-center gap-2 px-4 py-2.5 rounded-xl transition-transform ${isDisabled ? 'opacity-40 cursor-not-allowed' : 'active:scale-95'}`}
                              style={{
                                background: 'var(--cream)',
                                border: `2px solid ${qtyInThisBag > 0 ? 'var(--brown)' : '#e8d5c0'}`,
                                boxShadow: '0 1px 4px rgba(61,31,10,0.08)',
                                color: 'var(--brown)',
                              }}>
                              {img
                                ? <img src={img} className="w-9 h-9 rounded-lg object-cover flex-shrink-0" alt={m.lo} loading="lazy" />
                                : <span className="text-2xl flex-shrink-0 leading-none">{EMOJIS[i] || '🍱'}</span>
                              }
                              <span className="font-black text-sm">{m.lo}</span>
                              {qtyInThisBag > 0 && (
                                <span className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-black flex-shrink-0"
                                  style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
                                  {qtyInThisBag}
                                </span>
                              )}
                            </button>
                          )
                        })
                      ) : (
                        // Items mode: only show pre-selected items, limited by ordered qty
                        Object.entries(selected).map(([idx]) => {
                          const img = images[+idx]
                          const name = menus[+idx]?.lo || ''
                          const itemOrdered = selected[+idx] || 0
                          const itemPackedTotal = bagPacks.reduce((s, b) => s + (b[idx] || 0), 0)
                          const itemRemaining = itemOrdered - itemPackedTotal
                          const qtyInThisBag = bag[idx] || 0
                          const isDisabled = itemRemaining <= 0
                          return (
                            <button key={idx}
                              disabled={isDisabled}
                              onClick={() => addItemToBag(n, idx)}
                              className={`flex items-center gap-2 px-4 py-2.5 rounded-xl transition-transform ${isDisabled ? 'opacity-40 cursor-not-allowed' : 'active:scale-95'}`}
                              style={{
                                background: 'var(--cream)',
                                border: `2px solid ${qtyInThisBag > 0 ? 'var(--brown)' : '#e8d5c0'}`,
                                boxShadow: '0 1px 4px rgba(61,31,10,0.08)',
                                color: 'var(--brown)',
                              }}>
                              {img
                                ? <img src={img} className="w-9 h-9 rounded-lg object-cover flex-shrink-0" alt={name} loading="lazy" />
                                : <span className="text-2xl flex-shrink-0 leading-none">{EMOJIS[+idx] || '🍱'}</span>
                              }
                              <span className="font-black text-sm">{name}</span>
                              {qtyInThisBag > 0 && (
                                <span className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-black flex-shrink-0"
                                  style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
                                  {qtyInThisBag}
                                </span>
                              )}
                            </button>
                          )
                        })
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* ── Add Bag button ── */}
            <div className="flex justify-end mt-4 mb-2">
              <button
                onClick={() => setBagPacks(prev => [...prev, {}])}
                className="flex items-center gap-2 px-6 py-3 rounded-2xl font-black text-base active:scale-95 transition-all"
                style={{ background: 'var(--brown)', color: 'var(--cream)', boxShadow: '0 4px 12px rgba(61,31,10,0.25)' }}>
                ➕ ເພີ່ມຖົງ
              </button>
            </div>
          </div>

          {/* Always-visible bottom bar */}
          <div className="px-4 pt-3 pb-5 border-t-2 border-[#e8d5c0] flex flex-col gap-2"
            style={{ background: 'var(--warm-white)', flexShrink: 0 }}>
            {bagPacks.every(b => !Object.keys(b).length) && (
              <div className="text-center text-sm font-bold mb-1" style={{ color: 'var(--gray3)' }}>
                {bagMode === 'bags' ? 'ໃສ່ສິນຄ້າຢ່າງໜ້ອຍ 1 ຖົງ' : 'ເລືອກດ່ວນ ຫຼື ໃສ່ຢ່າງໜ້ອຍ 1 ຖົງ'}
              </div>
            )}
            <button
              className="btn-primary py-4 text-lg font-black"
              disabled={bagPacks.every(b => !Object.keys(b).length)}
              onClick={() => setStep(3)}>
              ✓ ຢືນຢັນ · Confirm
            </button>
            <button className="btn-outline py-3 text-base" onClick={() => setStep(1)}>← ກັບຄືນ · Back</button>
          </div>
        </>
      )}

      {/* ─── STEP 3: Summary + QR ─── */}
      {step === 3 && (
        <>
          {/* Sub-header — scrolls with page */}
          <div className="text-center py-4" style={{ background: 'var(--brown)' }}>
            <div className="font-serif text-xl font-black" style={{ color: 'var(--cream)' }}>ສະຫຼຸບ · ຊຳລະເງິນ</div>
          </div>

          {/* Natural-flow content — browser window scrollbar */}
          <div className="p-4 flex flex-col gap-4">

            {/* 1. Items — inner scroll, shows 3 rows before scrolling */}
            <div className="rounded-2xl overflow-hidden border-2 border-[#e8d5c0]" style={{ background: 'var(--warm-white)' }}>
              <div className="px-4 pt-3 pb-2 flex items-center justify-between border-b border-[#e8d5c0]">
                <span className="text-xs font-black tracking-widest uppercase" style={{ color: 'var(--gray3)' }}>ລາຍການ · Items</span>
                <span className="text-xs font-bold px-2 py-0.5 rounded-full" style={{ background: 'var(--cream2)', color: 'var(--brown)' }}>
                  {totalItems} ກ້ອນ
                </span>
              </div>
              {/* maxHeight = 3 rows × 61px (py-3 + h-9 + border) */}
              <div className="overflow-y-auto" style={{ maxHeight: 183 }}>
                {Object.entries(effectiveSelected).map(([i, qty]) => (
                  <div key={i} className="flex items-center gap-3 px-4 py-3 border-b border-[#f5ebe0] last:border-0">
                    {images[+i]
                      ? <img src={images[+i]} className="w-9 h-9 rounded-xl object-cover flex-shrink-0" alt="" loading="lazy" />
                      : <span className="text-2xl flex-shrink-0 leading-none w-9 text-center">{EMOJIS[+i] || '🍱'}</span>}
                    <span className="flex-1 text-sm font-bold" style={{ color: 'var(--brown)' }}>{menus[+i]?.lo}</span>
                    <span className="text-sm font-black flex-shrink-0" style={{ color: 'var(--brown)' }}>×{qty}</span>
                    <span className="text-sm font-bold flex-shrink-0 ml-2" style={{ color: 'var(--gray3)' }}>{((prices[+i] || 0) * qty).toLocaleString()}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* 2. Total price */}
            <div className="rounded-2xl overflow-hidden border-2 border-[#3d1f0a]">
              <div className="px-5 py-5 flex items-center justify-between" style={{ background: 'var(--brown)' }}>
                <div>
                  <div className="text-xs font-black tracking-widest uppercase" style={{ color: 'rgba(253,246,238,0.6)' }}>ລວມທັງໝົດ</div>
                  <div className="text-xs font-black tracking-widest uppercase" style={{ color: 'rgba(253,246,238,0.6)' }}>TOTAL AMOUNT</div>
                </div>
                <div className="text-right">
                  <div className="font-serif font-black leading-none" style={{ fontSize: 38, color: 'var(--cream)' }}>
                    {totalPrice.toLocaleString()}
                  </div>
                  <div className="text-sm font-black mt-1" style={{ color: 'rgba(253,246,238,0.65)' }}>ກີບ (LAK)</div>
                </div>
              </div>
            </div>

          </div>

          {/* Submit bar — sticky at bottom of viewport while page scrolls */}
          <div className="sticky bottom-0 p-4 border-t-2 border-[#e8d5c0] flex flex-col gap-2" style={{ background: 'var(--warm-white)' }}>
            <button className="btn-primary" onClick={submitOrder} disabled={submitting}>
              {submitting ? 'ກຳລັງສົ່ງ...' : 'ຮັບບັດຄິວ · Get Ticket'}
            </button>
            <button className="btn-outline" onClick={() => setStep(2)}>← ກັບຄືນ</button>
          </div>
        </>
      )}

      {/* ─── STEP 4: Ticket ─── */}
      {step === 4 && qnum && ticket && (
        <>
          <div className="sticky top-0 z-10 text-center py-4" style={{ background: 'var(--brown)' }}>
            <div className="font-serif text-xl font-black" style={{ color: 'var(--cream)' }}>ບັດຄິວ · Queue Ticket</div>
          </div>

          <div className="flex-1 overflow-y-auto p-6">
            <div className="w-full max-w-sm mx-auto rounded-2xl overflow-hidden border-2 border-[#3d1f0a] shadow-xl animate-bounce-in">
              <div className="text-center py-5" style={{ background: 'var(--brown)' }}>
                <div className="font-serif text-xl font-black" style={{ color: 'var(--cream)' }}>{shopInfo.name}</div>
                <div className="text-xs tracking-widest uppercase mt-1" style={{ color: 'rgba(253,246,238,0.5)' }}>Queue Ticket</div>
              </div>
              <div className="text-center py-6 px-4" style={{ background: 'var(--warm-white)' }}>
                <div className="text-xs font-black tracking-widest uppercase mb-1" style={{ color: 'var(--gray3)' }}>ເລກຄິວ · QUEUE</div>
                <div className="font-serif font-black leading-none mb-4" style={{ fontSize: 80, color: 'var(--brown)' }}>
                  {String(qnum).padStart(4, '0')}
                </div>
                <div className="rounded-xl p-3 text-sm font-bold text-left leading-loose" style={{ background: 'var(--cream2)', color: 'var(--brown2)' }}>
                  {ticket.items.map((it, i) => (
                    <div key={i}>{it.name} × {it.qty}</div>
                  ))}
                  {ticket.bags && <div className="text-xs mt-1" style={{ color: 'var(--gray3)' }}>{ticket.bags}</div>}
                </div>
                <div className="flex justify-between text-xs font-bold mt-3 px-1" style={{ color: 'var(--gray3)' }}>
                  <span>ລວມ: {ticket.total.toLocaleString()} ກີບ</span>
                  <span>{new Date(ticket.at).toLocaleTimeString('lo-LA', { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                </div>
              </div>
              <TicketState ticket={ticket} />
            </div>
            {ticket.state === 'wait' && payQr && <PayBox ticket={ticket} qr={payQr} />}
            <ContactSection />
          </div>

          <div className="p-4 border-t-2 border-[#e8d5c0] flex flex-col gap-2" style={{ background: 'var(--warm-white)' }}>
            <button
              className="w-full py-3 rounded-2xl font-black text-sm active:scale-95 transition-all"
              style={{ background: 'var(--cream2)', color: 'var(--brown)', border: '2px solid var(--cream3)' }}
              onClick={async () => {
                // Draw ticket as PNG on canvas
                const W = 600
                const lineH = 38
                const boxH = ticket.items.length * lineH + 56
                const H = 120 + 180 + boxH + 70
                const canvas = document.createElement('canvas')
                canvas.width = W; canvas.height = H
                const ctx = canvas.getContext('2d')

                // Background
                ctx.fillStyle = '#fdf6ee'; ctx.fillRect(0, 0, W, H)

                // Brown header
                ctx.fillStyle = '#3d1f0a'; ctx.fillRect(0, 0, W, 120)
                ctx.fillStyle = '#fdf6ee'; ctx.textAlign = 'center'
                ctx.font = 'bold 30px serif'
                ctx.fillText(shopInfo.name || 'Basic Chinese Bun', W / 2, 58)
                ctx.font = '13px sans-serif'; ctx.fillStyle = 'rgba(253,246,238,0.5)'
                ctx.fillText('QUEUE TICKET', W / 2, 88)

                // Queue label
                ctx.fillStyle = '#aaa'; ctx.font = 'bold 14px sans-serif'
                ctx.fillText('ເລກຄິວ · QUEUE', W / 2, 148)

                // Queue number
                ctx.fillStyle = '#3d1f0a'; ctx.font = 'bold 110px serif'
                ctx.fillText(String(qnum).padStart(4, '0'), W / 2, 268)

                // Items box
                const boxY = 300
                ctx.fillStyle = '#f5ebe0'
                ctx.beginPath()
                ctx.roundRect ? ctx.roundRect(40, boxY, W - 80, boxH, 14) : ctx.rect(40, boxY, W - 80, boxH)
                ctx.fill()
                ctx.fillStyle = '#6b4226'; ctx.font = 'bold 20px sans-serif'; ctx.textAlign = 'left'
                let y = boxY + 38
                ticket.items.forEach(it => { ctx.fillText(`${it.name}  ×${it.qty}`, 64, y); y += lineH })
                ctx.fillStyle = '#999'; ctx.font = '15px sans-serif'
                ctx.fillText(`ລວມ: ${ticket.total.toLocaleString()} ກີບ`, 64, boxY + boxH - 16)

                // Footer
                ctx.fillStyle = '#f0e0cc'; ctx.fillRect(0, boxY + boxH + 14, W, H)
                ctx.fillStyle = '#6b4226'; ctx.font = 'bold 18px sans-serif'; ctx.textAlign = 'center'
                ctx.fillText('ກະລຸນາລໍຖ້າການຮຽກຄິວ', W / 2, boxY + boxH + 52)

                const qstr = String(qnum).padStart(4, '0')
                const blob = await new Promise(r => canvas.toBlob(r, 'image/png'))
                const file = new File([blob], `queue-${qstr}.png`, { type: 'image/png' })

                if (navigator.share && navigator.canShare?.({ files: [file] })) {
                  try { await navigator.share({ files: [file], title: `ບັດຄິວ #${qstr}` }); return } catch (_) {}
                }
                // Fallback: download
                const url = URL.createObjectURL(blob)
                const a = document.createElement('a'); a.href = url; a.download = `queue-${qstr}.png`; a.click()
                setTimeout(() => URL.revokeObjectURL(url), 1000)
              }}>
              🖼 ບັນທຶກຮູບບັດຄິວ
            </button>
            <button className="btn-primary" onClick={resetOrder}>+ ອໍເດີໃໝ່ · New Order</button>
          </div>
        </>
      )}
    </div>
  )
}

const STATES = {
  wait: ['#b45309', '💰 ຍັງບໍ່ໄດ້ຈ່າຍ', 'ຈ່າຍດ້ວຍ QR ຂ້າງລຸ່ມ ຫຼື ຈ່າຍຢູ່ເຄົາເຕີ'],
  paid: ['#2d6a2d', '✓ ຈ່າຍແລ້ວ', 'ພວກເຮົາກຳລັງກຽມໃຫ້ ກະລຸນາລໍຖ້າເອີ້ນຄິວ'],
  done: ['#2d6a2d', '🛍 ເຄື່ອງພ້ອມແລ້ວ', 'ມາຮັບຢູ່ໜ້າຮ້ານໄດ້ເລີຍ'],
  cancelled: ['#b3261e', '✕ ອໍເດີນີ້ຖືກຍົກເລີກ', 'ກະລຸນາຖາມພະນັກງານ'],
}

function TicketState({ ticket }) {
  const [color, title, text] = STATES[ticket.state] || STATES.wait
  if (ticket.state === 'wait' && ticket.screen) return (
    <div className="text-center py-4 px-4" role="status" style={{ background: color, color: '#fff' }}>
      <div className="font-black text-lg leading-snug">ໄປທີ່ຈໍໜ້າຮ້ານ ແລ້ວສະແກນ</div>
      <div className="flex items-center justify-center gap-4 my-3">
        <span className="font-black text-3xl">QR ເບີ</span>
        <span className="rounded-full flex items-center justify-center font-black leading-none"
          style={{ width: 92, height: 92, fontSize: 60, background: '#3d1f0a', color: '#fdf6ee', border: '4px solid #fdf6ee' }}>{ticket.screen}</span>
      </div>
      <div className="text-base font-black">{ticket.total.toLocaleString()} ກີບ</div>
    </div>
  )
  return (
    <div className="text-center py-4 px-4" role="status" style={{ background: color, color: '#fff' }}>
      <div className="font-black text-xl leading-snug">{title}</div>
      <div className="text-sm font-bold mt-1">{text}</div>
    </div>
  )
}

function PayBox({ ticket, qr }) {
  async function save() {
    const name = `pay-${String(ticket.qnum).padStart(4, '0')}.png`
    const blob = await (await fetch(qr)).blob()
    const file = new File([blob], name, { type: 'image/png' })
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return } catch (e) { if (e.name === 'AbortError') return }
    }
    const a = document.createElement('a'); a.href = qr; a.download = name; a.click()
  }
  return (
    <div className="w-full max-w-sm mx-auto mt-4 rounded-2xl p-4 text-center" style={{ background: '#fff', border: '2px solid #e8d5c0' }}>
      <div className="text-sm font-bold" style={{ color: 'var(--gray3)' }}>ຍອດທີ່ຕ້ອງຈ່າຍ</div>
      <div className="font-black leading-tight" style={{ fontSize: 34, color: 'var(--brown)' }}>{ticket.total.toLocaleString()} ກີບ</div>
      {ticket.off > 0 && <div className="text-xs font-bold" style={{ color: 'var(--gray3)' }}>ຫຼຸດໃຫ້ {ticket.off} ກີບ</div>}
      <img src={qr} alt="QR ຈ່າຍເງິນ" className="w-full max-w-[260px] mx-auto" />
      <button onClick={save} className="w-full py-3 rounded-2xl font-black text-base" style={{ background: 'var(--brown)', color: 'var(--cream)' }}>
        ບັນທຶກ QR ໄປຈ່າຍໃນແອັບທະນາຄານ
      </button>
      <div className="text-xs font-bold mt-2" style={{ color: 'var(--gray3)' }}>ຈ່າຍເງິນສົດ ຈ່າຍຢູ່ເຄົາເຕີໄດ້ເລີຍ</div>
    </div>
  )
}
