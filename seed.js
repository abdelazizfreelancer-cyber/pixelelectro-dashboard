'use strict';

// Loads the website's current real content (from seed/source.html) into the database. Safe to re-run: does nothing if content exists.
const fs = require('fs'),
  path = require('path'),
  vm = require('vm');
const {
  q,
  tx,
  now,
  setSetting,
  getSetting,
  log,
  ROOT
} = require('./lib/db');
const {
  cleanItem,
  searchText
} = require('./lib/validate');
async function seed({
  force = false
} = {}) {
  if (!force && (await q.get("SELECT 1 x FROM items LIMIT 1"))) return false;
  const src = fs.readFileSync(path.join(ROOT, 'seed', 'source.html'), 'utf8'),
    out = {};
  for (const name of ['T', 'P', 'SV', 'FAQ', 'PR', 'WHY', 'CATS']) {
    let i = src.indexOf('\nconst ' + name + '=');
    if (i < 0) throw new Error('seed: missing ' + name);
    i += 7 + name.length + 1;
    let d = 0,
      j = i,
      str = null;
    for (; j < src.length; j++) {
      const c = src[j];
      if (str) {
        if (c === '\\') j++;else if (c === str) str = null;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') str = c;else if ('[{'.includes(c)) d++;else if (']}'.includes(c)) {
        d--;
        if (!d) break;
      }
    }
    out[name] = vm.runInNewContext('(' + src.slice(i, j + 1) + ')');
  }
  const {
      T,
      P,
      SV,
      FAQ,
      PR,
      WHY
    } = out,
    bi = a => ({
      en: a[0],
      ar: a[1]
    }),
    t = k => bi(T[k]);
  // copy design files into uploads/seed and register them in the media library
  // the design files ship with the app (public/uploads/seed); register them in the media library with one statement
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'manifest.json'), 'utf8')), url = {}, rows = [];
  for (const dir of ['img', 'logos']) for (const { f, size } of manifest[dir]) { const u = `/uploads/seed/${dir}/${f}`; url[dir + '/' + f] = u; rows.push([f, u, 'image', f.endsWith('.png') ? 'image/png' : 'image/webp', size, now()]); }
  await q.run('INSERT OR IGNORE INTO media(name,url,kind,mime,size,created_at) VALUES ' + rows.map(() => '(?,?,?,?,?,?)').join(','), ...rows.flat());
  const add = async (type, status, sort, feat, data, langs = 'en,ar') => {
    const cat = type === 'projects' ? data.category : null;
    return (await q.run('INSERT INTO items(type,status,sort,featured,cat,langs,data,q,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)', type, status, sort, feat ? 1 : 0, cat, langs, JSON.stringify(data), searchText(type, data), now(), now())).lastInsertRowid;
  };
  const catMap = {
    g: 'graphic',
    m: 'motion',
    v: 'photography',
    c: 'marketing',
    w: 'web',
    a: 'ai'
  };
  const iconOf = ['palette', 'clapperboard', 'megaphone', 'pen-tool', 'cpu'];
  await tx(async () => {
    const pid = {};
    // projects (cover + extra images come from the real portfolio files)
    for (const [i, p] of P.entries()) {
      const k = p[0],
        imgs = Array.from({
          length: p[3]
        }, (_, n) => url[`img/${k}-${n + 1}.webp`]).filter(Boolean);
      pid[k] = await add('projects', 'published', i + 1, i < 6, {
        title: {
          en: p[1],
          ar: p[2]
        },
        desc: bi(p[5]),
        cover: imgs[0] || '',
        images: imgs.slice(1),
        videos: [],
        category: catMap[['w', 'a', 'm', 'v', 'g', 'c'].find(c => p[6].includes(c))] || 'graphic',
        service: null,
        client: p[1],
        date: '',
        url: '',
        links: []
      });
    }
    // services (5 main areas, sub-services, related projects found through their sample images)
    for (const [i, s] of SV.entries()) {
      const rel = [...new Set((s[3] || []).map(x => pid[String(x).replace(/-\d+$/, '')]).filter(Boolean))];
      const id = await add('services', 'published', i + 1, false, {
        name: bi(s[0]),
        desc: bi(s[1]),
        image: url[`img/${(s[3] || [])[0]}.webp`] || '',
        icon: iconOf[i] || '',
        video: '',
        subs: s[2].map(bi),
        projects: rel
      });
      for (const r of rel) {
        const row = await q.get('SELECT data FROM items WHERE id=?', r),
          d = JSON.parse(row.data);
        if (!d.service) {
          d.service = id;
          await q.run('UPDATE items SET data=? WHERE id=?', JSON.stringify(d), r);
        }
      }
    }
    // clients = the brands in the portfolio, using the logos cut from the design file
    for (const [i, p] of P.entries()) await add('clients', 'visible', i + 1, false, {
      name: {
        en: p[1],
        ar: p[2]
      },
      logo: url[`logos/${p[0]}.webp`] || '',
      url: '',
      desc: bi(p[5])
    });
    for (const [i, f] of FAQ.entries()) await add('faqs', 'published', i + 1, false, {
      q: bi(f[0]),
      a: bi(f[1])
    });
  });
  await setSetting('home', {
    hero: {
      headline: t('h1'),
      desc1: t('hp1'),
      desc2: t('hp2'),
      tagline: t('tag'),
      btn1: {
        label: t('b1'),
        link: '#services'
      },
      btn2: {
        label: t('b2'),
        link: '#portfolio'
      },
      image: '',
      video: '',
      thumb: '',
      autoplay: true,
      muted: true,
      loop: true
    },
    stats: [{
      value: String(P.length),
      label: {
        en: 'brands in our portfolio',
        ar: 'براند في أعمالنا'
      },
      visible: true
    }, {
      value: String(SV.length),
      label: {
        en: 'service areas',
        ar: 'مجالات خدمة'
      },
      visible: true
    }, {
      value: String(SV.reduce((n, s) => n + s[2].length, 0)),
      label: {
        en: 'services',
        ar: 'خدمة'
      },
      visible: true
    }],
    featuredServices: (await q.all("SELECT id FROM items WHERE type='services' ORDER BY sort")).map(x => x.id),
    featuredProjects: {
      count: 6,
      ids: (await q.all("SELECT id FROM items WHERE type='projects' AND featured=1 ORDER BY sort")).map(x => x.id)
    },
    servicesTitle: t('svcH'),
    portfolioTitle: t('pfH'),
    portfolioDesc: t('pfP'),
    why: {
      title: t('whyH'),
      desc: t('whyP'),
      items: WHY.map(w => ({
        title: bi(w[0]),
        desc: bi(w[1]),
        icon: ''
      }))
    },
    process: {
      title: t('procH'),
      steps: PR.map(w => ({
        title: bi(w[0]),
        desc: bi(w[1])
      }))
    },
    clientsTitle: t('cliH'),
    clientsDesc: t('cliP'),
    faqTitle: t('faqH'),
    banner: {
      eyebrow: t('ctK'),
      headline: t('ctH'),
      desc: t('ctP'),
      btnLabel: {
        en: 'WhatsApp',
        ar: 'واتساب'
      },
      btnLink: ''
    }
  });
  await setSetting('about', {
    title: t('aboutH'),
    p1: t('words'),
    p2: {
      en: '',
      ar: ''
    },
    vision: {
      title: t('vis'),
      desc: t('visP')
    },
    mission: {
      title: t('mis'),
      desc: t('misP')
    },
    image: '',
    video: '',
    sections: []
  });
  await setSetting('site', {
    company: 'PixelElectro',
    email: '',
    phone: '',
    whatsapp: '',
    socials: {
      facebook: '',
      instagram: '',
      tiktok: ''
    },
    logo: '',
    favicon: '',
    footer: t('footP'),
    copyright: t('rights'),
    seo: {
      title: {
        en: 'PixelElectro – Creative, Marketing & Technology Agency',
        ar: 'PixelElectro – وكالة إبداع وتسويق وتقنية'
      },
      desc: {
        en: T.hp1[0],
        ar: T.hp1[1]
      }
    },
    status: 'online',
    maxImageMB: 15,
    maxVideoMB: 500
  });
  await log(null, 'seed', 'system', null, 'initial content');
  return true;
}
module.exports = {
  seed
};
if (require.main === module) (async () => { await require('./lib/db').init(); console.log((await seed({ force: process.argv.includes('--force') })) ? 'Seeded.' : 'Database already has content. Nothing to do.'); process.exit(0); })().catch(e => { console.error(e); process.exit(1); });