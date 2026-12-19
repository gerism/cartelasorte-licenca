// Servidor de licenças do Cartela da Sorte (só seu, um para todos os compradores)
// Mesma lógica do Lux Bingo: teste grátis + mensalidade via Pix (Mercado Pago), agora com Postgres.
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const SENHA = process.env.ADMIN_SENHA || '';
const DOMINIO = process.env.RAILWAY_PUBLIC_DOMAIN || '';
const url = process.env.DATABASE_URL;
const pool = new Pool({ connectionString: url, ssl: url && !/localhost|\/tmp|railway\.internal/.test(url) ? { rejectUnauthorized: false } : false });
const q = (t, p) => pool.query(t, p);

const app = express();
app.use(cors());
app.use(express.json());

const PADRAO = {
  valor: parseFloat(process.env.VALOR_ASSINATURA || '49.90'),
  mpToken: process.env.MP_TOKEN_ASSINATURA || '',
  chavePix: process.env.PIX_ASSINATURA_CHAVE || '',
  trialMinutos: 10080,        // 7 dias
  assinaturaMinutos: 43200,   // 30 dias
  whatsapp: '',
};
let CFG = { ...PADRAO };

async function init() {
  await q(`
    CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor JSONB);
    CREATE TABLE IF NOT EXISTS licencas (
      install_id TEXT PRIMARY KEY,
      instalado TIMESTAMPTZ DEFAULT now(),
      pago_ate TIMESTAMPTZ,
      nome TEXT, servidor TEXT, obs TEXT,
      visto_em TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS pagamentos (
      id TEXT PRIMARY KEY,
      install_id TEXT NOT NULL,
      valor NUMERIC(10,2),
      status TEXT DEFAULT 'pendente',
      criado_em TIMESTAMPTZ DEFAULT now()
    );`);
  const r = await q(`SELECT valor FROM config WHERE chave='licenca'`);
  CFG = { ...PADRAO, ...(r.rows[0]?.valor || {}) };
}
const salvarCfg = () => q(`INSERT INTO config VALUES('licenca',$1) ON CONFLICT (chave) DO UPDATE SET valor=$1`, [CFG]);

async function status(installId, extra = {}) {
  let lic = (await q(`SELECT * FROM licencas WHERE install_id=$1`, [installId])).rows[0];
  if (!lic) lic = (await q(`INSERT INTO licencas(install_id, nome, servidor) VALUES($1,$2,$3) RETURNING *`, [installId, extra.nome || null, extra.servidor || null])).rows[0];
  else q(`UPDATE licencas SET visto_em=now(), servidor=COALESCE($2,servidor), nome=COALESCE($3,nome) WHERE install_id=$1`, [installId, extra.servidor || null, extra.nome || null]).catch(() => {});
  const agora = Date.now();
  const trialFim = new Date(lic.instalado).getTime() + CFG.trialMinutos * 60000;
  const emTrial = agora < trialFim;
  const pagoAte = lic.pago_ate ? new Date(lic.pago_ate).getTime() : null;
  const assinaturaAtiva = !!(pagoAte && agora < pagoAte);
  return {
    liberado: emTrial || assinaturaAtiva, emTrial,
    minutosTrialRestantes: emTrial ? Math.ceil((trialFim - agora) / 60000) : 0,
    assinaturaAtiva, pagoAte,
    minutosAssinaturaRestantes: assinaturaAtiva ? Math.ceil((pagoAte - agora) / 60000) : 0,
    valorAssinatura: CFG.valor, chavePixAssinatura: CFG.chavePix, whatsapp: CFG.whatsapp,
    pixAutomatico: !!CFG.mpToken,
  };
}

async function liberar(installId, minutos) {
  const lic = (await q(`SELECT * FROM licencas WHERE install_id=$1`, [installId])).rows[0];
  const base = lic?.pago_ate && new Date(lic.pago_ate) > new Date() ? new Date(lic.pago_ate) : new Date();
  const ate = new Date(base.getTime() + minutos * 60000);
  await q(`INSERT INTO licencas(install_id, pago_ate) VALUES($1,$2) ON CONFLICT (install_id) DO UPDATE SET pago_ate=$2`, [installId, ate]);
  return ate;
}

async function conferirPagamento(id) {
  if (!CFG.mpToken) return;
  const p = (await q(`SELECT * FROM pagamentos WHERE id=$1`, [String(id)])).rows[0];
  if (!p || p.status !== 'pendente') return;
  const r = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, { headers: { Authorization: `Bearer ${CFG.mpToken}` } });
  const d = await r.json();
  if (d.status === 'approved') {
    const u = await q(`UPDATE pagamentos SET status='pago' WHERE id=$1 AND status='pendente' RETURNING install_id`, [String(id)]);
    if (u.rows[0]) { const ate = await liberar(u.rows[0].install_id, CFG.assinaturaMinutos); console.log('[ASSINATURA] liberado até', ate.toISOString(), u.rows[0].install_id); }
  } else if (['cancelled', 'rejected', 'expired'].includes(d.status)) {
    await q(`UPDATE pagamentos SET status=$2 WHERE id=$1`, [String(id), d.status]);
  }
}

app.get('/', (_, res) => res.send('Licenças Cartela da Sorte ✅'));

app.get('/licenca/:installId', async (req, res) => {
  try { res.json({ ok: true, ...(await status(req.params.installId, { servidor: req.query.servidor, nome: req.query.nome })) }); }
  catch (e) { res.json({ ok: false, erro: e.message }); }
});

app.post('/assinatura/pagar/:installId', async (req, res) => {
  const { installId } = req.params;
  if (!CFG.mpToken) return res.json({ ok: false, erro: 'Pix automático não configurado. Pague na chave Pix e mande o comprovante.' });
  const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
  if (cpf.length !== 11) return res.json({ ok: false, erro: 'CPF inválido. Digite os 11 dígitos.' });
  const nome = String(req.body?.nome || 'Cliente').trim().split(/\s+/);
  try {
    const r = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: { Authorization: `Bearer ${CFG.mpToken}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': `lic-${installId}-${Date.now()}` },
      body: JSON.stringify({
        transaction_amount: Number(CFG.valor), description: 'Cartela da Sorte - Mensalidade', payment_method_id: 'pix',
        payer: { email: req.body?.email || 'cliente@cartelasorte.app', first_name: nome[0], last_name: nome.slice(1).join(' ') || nome[0], identification: { type: 'CPF', number: cpf } },
        notification_url: DOMINIO ? `https://${DOMINIO}/webhook-assinatura` : undefined,
        metadata: { install_id: installId },
      }),
    });
    const d = await r.json();
    if (!d.id) return res.json({ ok: false, erro: d.message || 'Erro ao gerar Pix' });
    await q(`INSERT INTO pagamentos(id, install_id, valor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [String(d.id), installId, CFG.valor]);
    const t = d.point_of_interaction?.transaction_data || {};
    res.json({ ok: true, qrCode: t.qr_code, qrCodeBase64: t.qr_code_base64, valor: CFG.valor, expiracao: 1800 });
  } catch (e) { res.json({ ok: false, erro: e.message }); }
});

app.post('/webhook-assinatura', (req, res) => {
  res.sendStatus(200);
  const id = req.body?.data?.id || req.body?.resource;
  if (id) conferirPagamento(id).catch((e) => console.log('[WEBHOOK]', e.message));
});

// ===== administração (só você) =====
const adm = (req, res, next) => (SENHA && req.headers['x-senha'] === SENHA ? next() : res.status(401).json({ ok: false, erro: 'Não autorizado' }));
app.get('/admin/config', adm, (_, res) => res.json({ ok: true, config: CFG }));
app.post('/admin/config', adm, async (req, res) => {
  for (const k of Object.keys(PADRAO)) if (k in (req.body || {})) CFG[k] = typeof PADRAO[k] === 'number' ? Number(req.body[k]) || PADRAO[k] : String(req.body[k]).trim();
  await salvarCfg();
  res.json({ ok: true, config: CFG });
});
app.get('/admin/licencas', adm, async (_, res) => {
  const r = await q(`SELECT * FROM licencas ORDER BY visto_em DESC LIMIT 500`);
  res.json({ ok: true, licencas: r.rows });
});
// liberação manual (quando receber Pix direto na sua chave): POST /admin/liberar/install_xxx  {"dias":30}
app.post('/admin/liberar/:installId', adm, async (req, res) => {
  const dias = Number(req.body?.dias || 30);
  const ate = await liberar(req.params.installId, dias * 1440);
  res.json({ ok: true, pagoAte: ate });
});
app.post('/admin/bloquear/:installId', adm, async (req, res) => {
  await q(`UPDATE licencas SET pago_ate=now(), instalado=now() - interval '3650 days' WHERE install_id=$1`, [req.params.installId]);
  res.json({ ok: true });
});
// painel simples no navegador: /admin?senha=SUA_SENHA
app.get('/admin', async (req, res) => {
  if (!SENHA || req.query.senha !== SENHA) return res.status(401).send('Não autorizado');
  const r = await q(`SELECT * FROM licencas ORDER BY visto_em DESC LIMIT 500`);
  const f = (d) => (d ? new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '-');
  res.send(`<!doctype html><meta name="viewport" content="width=device-width"><title>Licenças</title>
  <style>body{font-family:sans-serif;background:#0b1650;color:#fff;padding:10px}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border:1px solid #345;padding:6px}button{padding:6px 10px}</style>
  <h2>Licenças (${r.rows.length})</h2><table><tr><th>Install ID</th><th>Servidor</th><th>Instalado</th><th>Pago até</th><th>Visto</th><th></th></tr>
  ${r.rows.map((l) => `<tr><td>${l.install_id}</td><td>${l.servidor || ''}</td><td>${f(l.instalado)}</td><td>${f(l.pago_ate)}</td><td>${f(l.visto_em)}</td>
  <td><button onclick="lib('${l.install_id}')">+30 dias</button></td></tr>`).join('')}</table>
  <script>function lib(id){fetch('/admin/liberar/'+id,{method:'POST',headers:{'Content-Type':'application/json','x-senha':${JSON.stringify(req.query.senha)}},body:'{"dias":30}'}).then(()=>location.reload())}</script>`);
});

(async () => {
  await init();
  setInterval(async () => {
    try {
      const p = (await q(`SELECT id FROM pagamentos WHERE status='pendente' AND criado_em > now() - interval '1 day'`)).rows;
      for (const x of p) await conferirPagamento(x.id);
    } catch (e) { console.log('[CICLO]', e.message); }
  }, 30000);
  app.listen(PORT, () => console.log('Licenças rodando na porta ' + PORT));
})().catch((e) => { console.error(e); process.exit(1); });
