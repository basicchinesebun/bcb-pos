import QRCode from 'qrcode'

// The shop's own Lao QR (BCEL OnePay). Adding tag 54 locks the amount, so the
// customer never types it. Tested with a real 1,000 kip transfer (CRC AFA2).
const SHOP_QR = '00020101021115312031041800520446CH630F395FE3E5138590016A00526628466257701082771041802030020316mch630f395fe3e515204581153034185802LA5922Soutthanou Lattanavong6002VT62120208593440466304FF41'

function crc16(text) {
  let crc = 0xffff
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i) << 8
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

export function laoQrText(amount) {
  const amt = String(Math.round(amount))
  const body = SHOP_QR.slice(0, -8).replace('010211', '010212')
  const at = body.indexOf('5802LA')
  const out = `${body.slice(0, at)}54${String(amt.length).padStart(2, '0')}${amt}${body.slice(at)}6304`
  return out + crc16(out)
}

export const laoQrImage = amount =>
  QRCode.toDataURL(laoQrText(amount), { errorCorrectionLevel: 'L', margin: 3, width: 900 })
