// lib/urunAile.js — Ürün birleştirme kuralı (dashboard, Excel ve asistanla aynı kural)
// Çeşitler önce ürüne toplanır, sonra sıralanır. Yem ve tohum kalemleri ayrı ürün kalır.
// NOT: api/chat.js'te aynı fonksiyonun bir kopyası var; kuralı değiştirirsen ikisini birlikte değiştir.

export function aileAdi(grup, u) {
  if (grup === 'Meyve') {
    if (/^Mandalina/.test(u)) return 'Mandalina';
    if (/^(Portakal|Diğer Portakallar)/.test(u)) return 'Portakal';
    if (/^(Elma |Diğer Elmalar)/.test(u)) return 'Elma';
    if (/(Sofralık|Kurutmalık) Üzüm|^Şaraplık Üzümler/.test(u)) return 'Üzüm';
    if (/Zeytin/.test(u)) return 'Zeytin';
    if (/^Greyfurt/.test(u)) return 'Greyfurt';
  } else if (grup === 'Sebze') {
    for (const k of ['Domates', 'Biber', 'Hıyar', 'Lahana', 'Marul', 'Turp', 'Soğan', 'Sarımsak', 'Kereviz']) if (u.startsWith(k + ' ')) return k;
    if (/^Kabak (Sakız|Çerezlik)/.test(u)) return 'Kabak';
  } else if (grup === 'Tahıl' || grup === 'Tarla Bitkileri') {
    if (u === 'Durum Buğdayı' || u === 'Buğday Durum Buğdayı Hariç') return 'Buğday';
    if (/^Arpa (Biralık|Diğer)$/.test(u)) return 'Arpa';
    if (/^Mercimek Kuru/.test(u)) return 'Mercimek';
    if (/^Bakla Kuru/.test(u)) return 'Bakla (kuru)';
    if (/^Ayçiçeği Tohumu/.test(u)) return 'Ayçiçeği';
    if (/^Fiğ \S+ Yeşil Ot$/.test(u)) return 'Fiğ (yeşil ot)';
    if (/^Fiğ \S+ Tohumu$/.test(u)) return 'Fiğ tohumu';
  }
  return u;
}

const KISA = { 'Limon Ve Misket Limonu': 'Limon', 'Muz Plantain Ve Benzerleri': 'Muz', 'Yenidünya Malta Eriği': 'Yenidünya',
  'Trabzon Hurması Cennet Elması': 'Trabzon hurması', 'Keçiboynuzu Harnup': 'Keçiboynuzu', 'Frenk İnciri Hint Mısır İnciri': 'Frenk inciri',
  'Şam Fıstığı Antep Fıstığı': 'Antep fıstığı', 'Patates Tatlı Patates Hariç': 'Patates', 'Greyfurt Altıntop': 'Greyfurt' };

export function kisaAd(u) {
  return KISA[u] || String(u).replace(/ İşlenmemiş$/, '').replace(/^(.*), Kesme$/, '$1 (kesme)');
}

// "Diğer…" / "Başka Yerde…" artık kalemleri sıralamaya girmez
export const ARTIK = /^(Diğer|Başka Yerde)/i;

// Pamuk türevleri (çiğit, lif) kütlünün içinde: toplamlarda ve ürün listesinde düşülür
export const PAMUK_TUREV = new Set(['Pamuk Çekirdeği Çiğit', 'Pamuk Çırçırlanmış Lifli']);

// DB'deki "Tahıl" etiketi aslında tüm tarla bitkileri
export const grupAdi = (g) => (g === 'Tahıl' ? 'Tarla Bitkileri' : g);
