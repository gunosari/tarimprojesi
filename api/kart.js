// api/kart.js — İl Karar Kartı (bilgi notu + tavsiye)
// İlke: SAYILAR ve SİNYALLER kodla hesaplanır (tarimdb.sqlite = dashboard'la aynı veri, aynı birleştirme kuralı).
//       Claude yalnızca hesaplanmış maddeleri yorumlar; rakam yazmaz, senaryo/güven oranı uydurmaz.
// İstek:  POST { il: "Mersin", yorum: false }  -> sadece sayılar (hızlı, Claude çağrılmaz)
//         POST { il: "Mersin", yorum: true }   -> sayılar + Claude yorumu (24 saat önbellek)
export const config = { runtime: 'nodejs', maxDuration: 60 };

import fs from 'fs';
import path from 'path';
import initSqlJs from 'sql.js';
import Anthropic from '@anthropic-ai/sdk';
import { aileAdi, kisaAd, ARTIK, PAMUK_TUREV, grupAdi } from '../lib/urunAile.js';

/** ===================== CONFIG ===================== **/
const DB_FILE = 'tarimdb.sqlite';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const MAX_TOKENS = 4096;          // yorum kısa ama model düşünmesi de bu sınırdan yer; temperature verilmiyor
const URUN_SAYISI = 12;           // sinyal tablosundaki en büyük ürün sayısı (birincilikler ayrıca eklenir)
const PENCERE = 5;
const YORUM_SURUM = 'v2';         // sinyal kuralları ya da prompt değişince artır                // trend penceresi: son 5 yıllık değişim (6 yıl)
const ALLOWED_ORIGINS = [
  'https://tarim.emomonsdijital.com',
  'https://tarimprojesi.vercel.app',
  'http://localhost:3000'
];

// Şeffaf sinyal kuralları — kartta da aynen gösterilir
export const KURALLAR = [
  { kod: 'kirmizi', isaret: '🔴', ad: 'Sürekli düşüş', tanim: 'Son 5 yıllık değişimin en az 4\'ü düşüş ve son yıl, 5 yıl öncesinin en az %10 altında.' },
  { kod: 'yesil',   isaret: '🟢', ad: 'Sürekli artış', tanim: 'Son 5 yıllık değişimin en az 4\'ü artış ve son yıl, 5 yıl öncesinin en az %10 üstünde.' },
  { kod: 'turuncu', isaret: '🟠', ad: 'Gerileme', tanim: 'Sürekli düşüş şartı tutmuyor ama son yıl, 5 yıl öncesinin en az %20 altında (tek yıllık değil, dönemsel kayıp).' },
  { kod: 'sari',    isaret: '🟡', ad: 'Son yıl düşüşü', tanim: 'Sürekli düşüş ya da gerileme yok ama son yıl bir önceki yıla göre en az %10 düşüş var (tek yıllık).' },
  { kod: 'dalgali', isaret: '🟡', ad: 'Dalgalı', tanim: 'Belirgin yön yok; son 6 yılda üretim ortalamanın etrafında %20\'den fazla oynuyor (değişkenlik katsayısı ≥ %20).' },
  { kod: 'notr',    isaret: '⚪', ad: 'Belirgin eğilim yok', tanim: 'Yukarıdakilerin hiçbiri değil.' }
];
const KURAL = Object.fromEntries(KURALLAR.map(k => [k.kod, k]));

/** ===================== DB ===================== **/
let DB = null;
async function getDB() {
  if (DB) return DB;
  const SQL = await initSqlJs({ locateFile: (f) => path.join(process.cwd(), 'node_modules/sql.js/dist', f) });
  const p = path.join(process.cwd(), 'public', DB_FILE);
  if (!fs.existsSync(p)) throw new Error('Veritabanı dosyası bulunamadı: ' + p);
  DB = new SQL.Database(fs.readFileSync(p));
  return DB;
}
function queryAll(db, sql, params = []) {
  const out = []; const st = db.prepare(sql); st.bind(params);
  while (st.step()) out.push(st.getAsObject());
  st.free(); return out;
}

/** ===================== YARDIMCILAR ===================== **/
const yuzde = (x) => (x * 100).toLocaleString('tr-TR', { maximumFractionDigits: 1 }) + '%';
const yuzdeTr = (x) => '%' + Math.abs(x * 100).toLocaleString('tr-TR', { maximumFractionDigits: 0 });

// Bir serinin (yıl -> değer) son PENCERE yılına bakıp sinyal üretir
export function sinyalHesapla(seriMap, Y) {
  const yillar = []; for (let y = Y - PENCERE; y <= Y; y++) yillar.push(y);
  const v = yillar.map(y => seriMap.get(y) || 0);
  const tumYillar = [...seriMap.keys()].sort((a, b) => a - b);
  let tepeYil = null, tepe = -1;
  for (const y of tumYillar) if ((seriMap.get(y) || 0) > tepe) { tepe = seriMap.get(y); tepeYil = y; }

  if (v.filter(x => x > 0).length < 4 || v[0] <= 0) {
    return { kod: 'notr', yillar, seri: v, aciklama: 'Seri kısa ya da eksik; eğilim hesaplanmadı.', tepeYil };
  }
  const d = v.slice(1).map((x, i) => x - v[i]);
  const dus = d.filter(x => x < 0).length, art = d.filter(x => x > 0).length;
  const son = v[v.length - 1], onceki = v[v.length - 2], ilk = v[0];
  const deg5 = (son - ilk) / ilk;
  const sonYil = onceki > 0 ? (son - onceki) / onceki : 0;
  const ort = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - ort) ** 2, 0) / v.length);
  const cv = ort > 0 ? sd / ort : 0;

  let kod;
  if (dus >= 4 && deg5 <= -0.10) kod = 'kirmizi';
  else if (art >= 4 && deg5 >= 0.10) kod = 'yesil';
  else if (deg5 <= -0.20) kod = 'turuncu';   // 5 yılda büyük kayıp, ama 4/5 düşüş şartı tutmuyor
  else if (sonYil <= -0.10) kod = 'sari';
  else if (cv >= 0.20) kod = 'dalgali';
  else kod = 'notr';

  // Not: yıl/sayı sonrası Türkçe ek (2020'ye, 4'ü) üretmemek için cümleler eksiz kuruldu
  // Küçük tabandan büyüyen ürünlerde %3.000 gibi değerler yerine "N katı" yaz
  const yon = (x) => (Math.abs(x) < 0.005 ? 'yaklaşık aynı' : x >= 1 ? 'yaklaşık ' + (1 + x).toLocaleString('tr-TR', { maximumFractionDigits: 1 }) + ' katı' : yuzdeTr(x) + (x < 0 ? ' aşağıda' : ' yukarıda'));
  const bes = `${Y - PENCERE} yılına göre ${yon(deg5)}`;
  let aciklama;
  if (kod === 'kirmizi') aciklama = `Son ${PENCERE} yılda ${dus} kez düştü; ${bes}.`;
  else if (kod === 'yesil') aciklama = `Son ${PENCERE} yılda ${art} kez arttı; ${bes}.`;
  else if (kod === 'turuncu') aciklama = `${bes[0].toUpperCase() + bes.slice(1)}; son ${PENCERE} yılda ${dus} kez düştü.` + (sonYil <= -0.10 ? ` Son yıl da ${yuzdeTr(sonYil)} düştü.` : '');
  else if (kod === 'sari') aciklama = `Son yıl ${yuzdeTr(sonYil)} düştü; öncesinde sürekli düşüş yok (son ${PENCERE} yılda ${dus} kez düşüş). ${bes[0].toUpperCase() + bes.slice(1)}.`;
  else if (kod === 'dalgali') aciklama = `Yıldan yıla dalgalı (değişkenlik ${yuzdeTr(cv)}); ${bes}.`;
  else aciklama = `Belirgin yön yok; ${bes}, son yıl ${Math.abs(sonYil) < 0.005 ? 'yaklaşık aynı' : (sonYil < 0 ? 'eksi ' : 'artı ') + yuzdeTr(sonYil)}.`;
  if (tepeYil && tepeYil !== Y && tepeYil >= Y - PENCERE) aciklama += ` En yüksek yıl: ${tepeYil}.`;

  return { kod, yillar, seri: v, dus, art, deg5, sonYil, cv, aciklama, tepeYil };
}

// İlin değişimini aynı ürünün Türkiye geneli değişimiyle karşılaştırır (neden tahmini yapmaz; yalnızca yön)
export function trKarsilastir(sg, trMap, Y) {
  if (!trMap) return null;
  const t = (y) => trMap.get(y) || 0, Y0 = Y - PENCERE;
  const trSon = t(Y - 1) > 0 ? (t(Y) - t(Y - 1)) / t(Y - 1) : null;
  const trDeg5 = t(Y0) > 0 ? (t(Y) - t(Y0)) / t(Y0) : null;
  if (trSon == null || trDeg5 == null) return null;
  const isr = (x) => (Math.abs(x) < 0.005 ? 'yaklaşık aynı' : (x < 0 ? 'eksi ' : 'artı ') + yuzdeTr(x));
  let yon = null, not;
  if (sg.sonYil != null && sg.sonYil <= -0.10) {            // ilde son yıl düşüşü var
    if (trSon <= -0.10) { yon = 'ayni'; not = `Türkiye genelinde de son yıl düşüş var (${isr(trSon)}).`; }
    else if (trSon > -0.05) { yon = 'ozgu'; not = `Türkiye genelinde son yıl belirgin düşüş yok (${isr(trSon)}); düşüş ile özgü.`; }
    else not = `Türkiye geneli son yıl ${isr(trSon)}.`;
  } else if (sg.deg5 != null && sg.deg5 <= -0.20) {          // ilde 5 yıllık kayıp var
    if (trDeg5 <= -0.10) { yon = 'ayni'; not = `Türkiye geneli de ${Y0} yılından bu yana geriledi (${isr(trDeg5)}).`; }
    else { yon = 'ozgu'; not = `Türkiye geneli ${Y0} yılından bu yana gerilemedi (${isr(trDeg5)}); kayıp ile özgü.`; }
  } else not = `Türkiye geneli: son yıl ${isr(trSon)}, ${Y0} yılına göre ${isr(trDeg5)}.`;
  return { sonYil: trSon, deg5: trDeg5, yon, not };
}

/** ===================== KART VERİSİ (tamamen kodla) ===================== **/
export function kartVerisi(db, il) {
  const Y = queryAll(db, `SELECT MAX("Yıl") y FROM kds`)[0].y;
  const Y0 = Y - PENCERE;

  // 1) Y yılında tüm illerin ürün aileleri (sıra ve pay için)
  const aileler = new Map();   // "grup|aile" -> { grup, ad, birim, v: Map(il->değer) }
  const ekle = (grup, ad, birim, ilAd, deger) => {
    if (!(deger > 0) || ARTIK.test(ad)) return;
    const k = grup + '|' + ad;
    let o = aileler.get(k);
    if (!o) { o = { grup, ad, birim, v: new Map() }; aileler.set(k, o); }
    o.v.set(ilAd, (o.v.get(ilAd) || 0) + deger);
  };
  for (const r of queryAll(db, `SELECT "İl" il, "Ürün Grubu" g, "Ürün" u, SUM("Üretim") d FROM kds WHERE "Yıl"=? GROUP BY 1,2,3`, [Y])) {
    if (PAMUK_TUREV.has(r.u)) continue;
    ekle(grupAdi(r.g), aileAdi(r.g, r.u), 'ton', r.il, r.d);
  }
  const ekYil = queryAll(db, `SELECT MAX("Yıl") y FROM kds_ek`)[0].y;
  if (ekYil === Y) {
    for (const r of queryAll(db, `SELECT "İl" il, "Ürün Grubu" g, "Ürün" u, "Birim" b, SUM("Miktar") d FROM kds_ek WHERE "Yıl"=? GROUP BY 1,2,3,4`, [Y]))
      ekle(r.g, r.u, r.b, r.il, r.d);
  }
  const siraPay = (o) => {
    const v = o.v.get(il) || 0; let tr = 0, ust = 0;
    for (const x of o.v.values()) { tr += x; if (x > v) ust++; }
    return { deger: v, tr, pay: tr ? v / tr : 0, sira: ust + 1 };
  };

  // 2) Birincilik / ikincilik / üçüncülük
  const BO = { ton: 0, 'baş': 1, adet: 2 };
  const dereceler = [];
  for (const o of aileler.values()) {
    if (!(o.v.get(il) > 0)) continue;
    const s = siraPay(o);
    if (s.sira <= 3) dereceler.push({ ad: kisaAd(o.ad), grup: o.grup, birim: o.birim, ...s });
  }
  dereceler.sort((a, b) => a.sira - b.sira || BO[a.birim] - BO[b.birim] || b.deger - a.deger);

  // 3) Ürün grupları: il üretimi, Türkiye payı ve sırası (Y)
  const grupIl = new Map();   // grup -> Map(il -> değer)
  for (const r of queryAll(db, `SELECT "İl" il, "Ürün Grubu" g, "Ürün" u, SUM("Üretim") d FROM kds WHERE "Yıl"=? GROUP BY 1,2,3`, [Y])) {
    if (PAMUK_TUREV.has(r.u)) continue;
    const g = grupAdi(r.g); if (!grupIl.has(g)) grupIl.set(g, new Map());
    const m = grupIl.get(g); m.set(r.il, (m.get(r.il) || 0) + r.d);
  }
  const toplamIl = new Map();
  for (const m of grupIl.values()) for (const [k, x] of m) toplamIl.set(k, (toplamIl.get(k) || 0) + x);
  const spMap = (m) => { const v = m.get(il) || 0; let tr = 0, ust = 0; for (const x of m.values()) { tr += x; if (x > v) ust++; } return { deger: v, tr, pay: tr ? v / tr : 0, sira: ust + 1 }; };
  const gruplar = ['Meyve', 'Sebze', 'Tarla Bitkileri'].filter(g => grupIl.has(g)).map(g => ({ grup: g, ...spMap(grupIl.get(g)) }));
  const toplam = spMap(toplamIl);

  // 4) İl serileri (tüm yıllar): toplam üretim, toplam alan, ürün aileleri
  const topSeri = new Map(), alanSeri = new Map(), urunSeri = new Map();   // urunSeri: "grup|aile" -> Map(yıl->değer)
  for (const r of queryAll(db, `SELECT "Yıl" y, "Ürün Grubu" g, "Ürün" u, SUM("Üretim") d, SUM("Alan") a FROM kds WHERE "İl"=? GROUP BY 1,2,3`, [il])) {
    if (PAMUK_TUREV.has(r.u)) continue;
    topSeri.set(r.y, (topSeri.get(r.y) || 0) + (r.d || 0));
    alanSeri.set(r.y, (alanSeri.get(r.y) || 0) + (r.a || 0));
    const ad = aileAdi(r.g, r.u); if (ARTIK.test(ad)) continue;
    const k = grupAdi(r.g) + '|' + ad;
    if (!urunSeri.has(k)) urunSeri.set(k, new Map());
    const m = urunSeri.get(k); m.set(r.y, (m.get(r.y) || 0) + (r.d || 0));
  }

  // 4b) Türkiye geneli aile serileri (pencere yılları): ilin değişimi Türkiye'den ayrışıyor mu?
  const trSeri = new Map(), trTop = new Map();
  for (const r of queryAll(db, `SELECT "Yıl" y, "Ürün Grubu" g, "Ürün" u, SUM("Üretim") d FROM kds WHERE "Yıl">=? GROUP BY 1,2,3`, [Y0])) {
    if (PAMUK_TUREV.has(r.u)) continue;
    trTop.set(r.y, (trTop.get(r.y) || 0) + (r.d || 0));
    const k = grupAdi(r.g) + '|' + aileAdi(r.g, r.u);
    if (!trSeri.has(k)) trSeri.set(k, new Map());
    const m = trSeri.get(k); m.set(r.y, (m.get(r.y) || 0) + (r.d || 0));
  }

  // 5) Sinyal tablosu: Y'de en büyük URUN_SAYISI ürün + ton bazlı Türkiye birincisi ürünler
  const anahtarlar = [...urunSeri.entries()].filter(([, m]) => (m.get(Y) || 0) > 0)
    .sort((a, b) => b[1].get(Y) - a[1].get(Y)).slice(0, URUN_SAYISI).map(([k]) => k);
  for (const dr of dereceler) if (dr.birim === 'ton' && dr.sira === 1) {
    const k = [...urunSeri.keys()].find(k => kisaAd(k.split('|')[1]) === dr.ad && k.startsWith(dr.grup + '|'));
    if (k && !anahtarlar.includes(k)) anahtarlar.push(k);
  }
  const urunler = anahtarlar.map(k => {
    const [grup, ad] = k.split('|');
    const o = aileler.get(k);
    const sp = o ? siraPay(o) : { deger: urunSeri.get(k).get(Y) || 0, pay: 0, sira: null, tr: 0 };
    const sinyal = sinyalHesapla(urunSeri.get(k), Y);
    return { ad: kisaAd(ad), grup, uretim: sp.deger, pay: sp.pay, sira: sp.sira, sinyal, tr: trKarsilastir(sinyal, trSeri.get(k), Y) };
  });
  const SO = { kirmizi: 0, turuncu: 1, sari: 2, dalgali: 3, yesil: 4, notr: 5 };
  urunler.sort((a, b) => SO[a.sinyal.kod] - SO[b.sinyal.kod] || b.uretim - a.uretim);

  return {
    il, yil: Y, pencere: [Y0, Y],
    toplam: (() => { const sg = sinyalHesapla(topSeri, Y); return { ...toplam, trToplam: toplam.tr, sinyal: sg, seri: Object.fromEntries(topSeri), tr: trKarsilastir(sg, trTop, Y) }; })(),
    alan: { sinyal: sinyalHesapla(alanSeri, Y), not: 'Ekim/dikim alanı, çift ekim dahil' },
    gruplar, dereceler, urunler,
    kurallar: KURALLAR,
    kaynak: `TÜİK bitkisel üretim istatistikleri (il, ${queryAll(db, `SELECT MIN("Yıl") y FROM kds`)[0].y}–${Y})` + (ekYil === Y ? '; hayvan varlığı ve süs bitkileri ' + Y : '')
  };
}

/** ===================== CLAUDE YORUMU (rakamsız) ===================== **/
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
function metin(resp) { return (resp.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim(); }
function jsonAl(t) { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a < 0 || b <= a) return null; try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; } }

// Claude'a giden özet: sadece hesaplanmış maddeler (adlar, sıra kelimeleri, sinyal etiketleri)
function ozetMaddeler(k) {
  const sk = (s) => KURAL[s.kod].isaret + ' ' + KURAL[s.kod].ad;
  const L = [];
  L.push(`İl: ${k.il}. Yıl: ${k.yil}. Trend penceresi: ${k.pencere[0]}–${k.pencere[1]}.`);
  const bir = k.dereceler.filter(d => d.sira === 1).map(d => d.ad);
  const iki = k.dereceler.filter(d => d.sira === 2).map(d => d.ad);
  const uc = k.dereceler.filter(d => d.sira === 3).map(d => d.ad);
  L.push(`Türkiye birincisi olduğu ürünler: ${bir.join(', ') || 'yok'}.`);
  if (iki.length) L.push(`Türkiye ikincisi: ${iki.join(', ')}.`);
  if (uc.length) L.push(`Türkiye üçüncüsü: ${uc.join(', ')}.`);
  for (const g of k.gruplar) L.push(`${g.grup}: Türkiye sırası ${g.sira}.`);
  L.push(`Toplam bitkisel üretim Türkiye sırası ${k.toplam.sira}. Toplam üretim sinyali: ${sk(k.toplam.sinyal)} — ${k.toplam.sinyal.aciklama}${k.toplam.tr ? ' ' + k.toplam.tr.not : ''}`);
  L.push(`Toplam ekim alanı sinyali: ${sk(k.alan.sinyal)} — ${k.alan.sinyal.aciklama}`);
  L.push('Ürün sinyalleri:');
  for (const u of k.urunler) L.push(`- ${u.ad} (${u.grup}${u.sira ? ', Türkiye ' + u.sira + '.' : ''}): ${sk(u.sinyal)} — ${u.sinyal.aciklama}${u.tr ? ' ' + u.tr.not : ''}`);
  return L.join('\n');
}

const YORUM_SYS = `Sen bir il tarım müdürlüğü için brifing notu yazan tarım ekonomistisin. Sana bir ilin KODLA HESAPLANMIŞ göstergeleri verilecek. Görevin bunları kısa ve doğru yorumlamak.

KESİN KURALLAR:
- Hiç rakam yazma (yüzde, ton, sıra numarası dahil). Yalnızca yıl yazabilirsin. Sıra için "birinci", "ikinci" gibi kelime kullan. Rakamlar kartta zaten gösteriliyor.
- Yalnızca verilen maddelere dayan. Yeni gösterge, senaryo, tahmin, güven oranı üretme.
- "Sürekli düşüş" ifadesini ve "yapısal" kelimesini yalnızca 🔴 işaretli kalemler için kullan.
- 🟠 "Gerileme" dönemsel bir kayıptır: "tek yıllık" deme, "sürekli" ya da "yapısal" da deme.
- 🟡 "Son yıl düşüşü" tek yıllıktır, kriz gibi anlatma.
- Açıklamada "En yüksek yıl" son yıldan farklıysa o ürün için "istikrarlı" ya da "kesintisiz artış" deme.
- Türkiye karşılaştırması: Türkiye geneli de aynı yönde düştüyse bunu söyle ve sorunun ile özgü olmadığını belirt. "İle özgü" denen düşüşte il düzeyinde sahada teyit öner. İki durumda da neden tahmin etme.
- Veride olmayan neden yazma (iklim, don, su, pazar, göç vb. diye tahmin yürütme). Nedeni bilinmeyen düşüş için "nedeninin sahada teyit edilmesi" öner.
- Kurum, program, proje adı uydurma. "Bakanlık", "İl Müdürlüğü", "kalkınma ajansı", "üretici birlikleri" gibi genel ifadeler kullan.
- Türkiye birincisi olunan ürünleri güçlü yön olarak öne çıkar.
- Sade, resmi ama akıcı Türkçe. Her öneri 1–2 cümle.
- Her öneri en az bir ürün adı ve somut bir eylem içersin: kimin, neyi yapacağı belli olsun (ör. ilçe bazında üretici görüşmesi ve alan tespiti, sözleşmeli üretim, işleme ya da depolama kapasitesi, sertifikalı fide/fidan, pazar ve ihracat bağlantısı, destek kriterlerinin gözden geçirilmesi).
- İçi boş kalıpları kullanma: "değerlendirilebilir", "önem arz etmektedir", "ortak değerlendirme yapılabilir", "takip edilmelidir", "dikkat edilmelidir". "İzlenmeli" diyeceksen nasıl ve hangi veriyle izleneceğini yaz.

ÇIKTI BİÇİMİ (başka hiçbir şey yazma, Markdown kullanma):
[GENEL]
4–5 cümlelik genel değerlendirme, tek paragraf.
[BAKANLIK]
- öneri
- öneri
[IL_MUDURLUGU]
- öneri
- öneri
[URETICI]
- öneri
- öneri
Her bölümde 1–2 öneri; her öneri ayrı satırda ve "- " ile başlar.`;

// Güvenlik ağı: yıl dışında rakam içeren cümleyi at (model kurala uymazsa uydurma sayı karta girmesin)
function rakamTemizle(s) {
  if (typeof s !== 'string') return '';
  const cumleler = s.match(/[^.!?]+[.!?]*/g) || [];
  return cumleler.filter(c => !(c.replace(/\b(19|20)\d{2}('?[a-zçğıöşü]*)?\b/gi, '').match(/\d/))).join('').trim();
}
export function yorumTemizle(j) {
  if (!j || typeof j !== 'object') return null;
  const liste = (a) => (Array.isArray(a) ? a : []).map(rakamTemizle).filter(Boolean).slice(0, 2);
  const out = { genel: rakamTemizle(j.genel), bakanlik: liste(j.bakanlik), il_mudurlugu: liste(j.il_mudurlugu), uretici: liste(j.uretici) };
  return out.genel || out.bakanlik.length || out.il_mudurlugu.length || out.uretici.length ? out : null;
}

// AKIŞ: Claude'un metni geldikçe satır/cümle bazında ayrıştırılır.
// Her TAMAMLANMIŞ cümle rakam süzgecinden geçip hemen gönderilir (yarım cümle gönderilmez).
const BOLUM = { GENEL: 'genel', BAKANLIK: 'bakanlik', IL_MUDURLUGU: 'il_mudurlugu', 'İL_MÜDÜRLÜĞÜ': 'il_mudurlugu', URETICI: 'uretici', 'ÜRETİCİ': 'uretici' };
const ETIKET = /^\W*\[?\s*(GENEL|BAKANLIK|IL_MUDURLUGU|İL_MÜDÜRLÜĞÜ|URETICI|ÜRETİCİ)\s*\]?\W*$/i;
const MADDE_BASI = /^\s*(?:[-*•–]|\d+[.)])\s+/;

export function yorumAyristirici(emit) {
  const yorum = { genel: '', bakanlik: [], il_mudurlugu: [], uretici: [] };
  let bolum = null, madde = -1, satir = '', cumle = '', basladi = false;
  const gonder = (c) => {                       // tamamlanmış cümleyi süz ve yay
    let t = c.trim(); if (!t || !bolum) return;
    if (!/[.!?…]$/.test(t)) t += '.';
    t = rakamTemizle(t); if (!t) return;
    if (bolum === 'genel') { yorum.genel += (yorum.genel ? ' ' : '') + t; emit({ bolum, madde: 0, metin: t }); }
    else if (madde >= 0 && madde < 2) {
      yorum[bolum][madde] = (yorum[bolum][madde] ? yorum[bolum][madde] + ' ' : '') + t;
      emit({ bolum, madde, metin: t });
    }
  };
  const etiketOlabilir = (x) => x.length <= 24 && /^[\s*#\[]*[A-Za-zİÜÇŞĞÖıüçşğö_]*\]?[\s*#:]*$/.test(x);
  const maddeOlabilir = (x) => /^\s*([-*•–]|\d+[.)]?)?\s*$/.test(x);
  const icerikBasla = (x) => {                  // satırın içerik olduğu kesinleşti
    basladi = true;
    if (bolum && bolum !== 'genel') madde++;   // öneri bölümlerinde her satır yeni madde
    cumle = x.replace(MADDE_BASI, '');
  };
  const cumleKontrol = () => { const m = cumle.match(/^([\s\S]*?[.!?…])\s$/); if (m) { gonder(m[1]); cumle = ''; } };
  return {
    yorum,
    ekle(parca) {
      for (const ch of parca) {
        if (ch === '\n') {
          if (!basladi) {
            const m = satir.match(ETIKET);
            if (m) { bolum = BOLUM[m[1].toLocaleUpperCase('tr')] || BOLUM[m[1].toUpperCase()] || null; madde = -1; }
            else if (satir.trim()) { icerikBasla(satir); }
          }
          if (cumle.trim()) gonder(cumle);
          satir = ''; cumle = ''; basladi = false; continue;
        }
        if (!basladi) {
          satir += ch;
          if (etiketOlabilir(satir) || maddeOlabilir(satir)) continue;   // henüz karar verilemez
          icerikBasla(satir); cumleKontrol(); continue;
        }
        cumle += ch; cumleKontrol();
      }
    },
    bitir() { this.ekle('\n'); }
  };
}

// Claude'dan akışla yorum üretir; her cümle emit ile dışarı verilir. Dönüş: { yorum } ya da { neden }
async function yorumUret(kart, emit = () => {}) {
  const stream = await anthropic.messages.create({
    model: MODEL, max_tokens: MAX_TOKENS, system: YORUM_SYS, stream: true,
    messages: [{ role: 'user', content: ozetMaddeler(kart) }]
  });
  const ay = yorumAyristirici(emit);
  let stop = null;
  for await (const ev of stream) {
    if (ev.type === 'message_delta') stop = ev.delta?.stop_reason ?? stop;
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') ay.ekle(ev.delta.text);
  }
  ay.bitir();
  const yorum = yorumTemizle(ay.yorum);
  if (yorum) return { yorum, kesik: stop === 'max_tokens' };
  const neden = stop === 'max_tokens' ? 'cevap uzunluk sınırında kesildi' : 'model beklenen biçimde cevap vermedi';
  console.error('Yorum boş:', neden, stop);
  return { neden };
}

/** ===================== RATE LIMIT + ÖNBELLEK ===================== **/
const rl = new Map(); const RL_WIN = 60000, RL_MAX = 20;
function rateOk(ip) {
  const now = Date.now(); const a = (rl.get(ip) || []).filter(t => now - t < RL_WIN);
  if (a.length >= RL_MAX) return false; a.push(now); rl.set(ip, a);
  if (rl.size > 500) for (const [k, t] of rl) if (now - t[t.length - 1] > RL_WIN) rl.delete(k);
  return true;
}
const yorumCache = new Map(); const TTL = 24 * 60 * 60 * 1000;

/** ===================== HANDLER ===================== **/
export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Sadece POST' });

  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (!rateOk(ip)) return res.status(429).json({ error: 'Çok sık istek; bir dakika sonra tekrar dene.' });

  try {
    const db = await getDB();
    const iller = new Set(queryAll(db, `SELECT DISTINCT "İl" il FROM kds`).map(r => r.il));
    const il = String((req.body && req.body.il) || '').trim();
    if (!iller.has(il)) return res.status(400).json({ error: 'Geçerli bir il adı gerekli.' });   // whitelist: prompt'a serbest metin girmez

    const kart = kartVerisi(db, il);
    if (!(req.body && req.body.yorum)) return res.status(200).json({ success: true, kart });

    const ck = il + '|' + kart.yil + '|' + YORUM_SURUM;   // kural/prompt değişince eski yorumlar kullanılmaz
    const c = yorumCache.get(ck);
    const onbellek = c && Date.now() - c.t < TTL ? c.y : null;

    // Akış modu (kart.html): SSE ile cümle cümle gönder
    if (req.body.akis) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      const yaz = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (onbellek) { yaz({ type: 'tam', yorum: onbellek }); yaz({ type: 'bitti', cached: true }); return res.end(); }
      let r;
      try { r = await yorumUret(kart, (x) => yaz({ type: 'cumle', ...x })); }
      catch (e) { console.error('Yorum hatası:', e.status, e.message); r = { neden: 'yapay zekâ servisine ulaşılamadı' + (e.status ? ' (HTTP ' + e.status + ')' : '') }; }
      if (r.yorum) { yorumCache.set(ck, { y: r.yorum, t: Date.now() }); yaz({ type: 'bitti', kesik: !!r.kesik }); }
      else yaz({ type: 'hata', error: `Yorum şu an üretilemedi (${r.neden}); sayılar ve sinyaller geçerli.` });
      return res.end();
    }

    // Tek parça mod (geriye uyumluluk)
    if (onbellek) return res.status(200).json({ success: true, kart, yorum: onbellek, cached: true });
    let yorum = null, neden = null;
    try { ({ yorum, neden } = await yorumUret(kart)); }
    catch (e) { console.error('Yorum hatası:', e.status, e.message); neden = 'yapay zekâ servisine ulaşılamadı' + (e.status ? ' (HTTP ' + e.status + ')' : ''); }
    if (yorum) yorumCache.set(ck, { y: yorum, t: Date.now() });
    return res.status(200).json({ success: true, kart, yorum,
      yorumHata: yorum ? null : `Yorum şu an üretilemedi (${neden || 'bilinmeyen neden'}); sayılar ve sinyaller geçerli.` });
  } catch (e) {
    console.error('kart hata:', e);
    if (res.headersSent) { try { res.write(`data: ${JSON.stringify({ type: 'hata', error: 'Kart üretilemedi.' })}\n\n`); } catch {} return res.end(); }
    return res.status(500).json({ error: 'Kart üretilemedi.' });
  }
}
