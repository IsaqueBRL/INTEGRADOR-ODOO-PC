// =====================================================================
// CONEXÃO COM O ODOO (nível de módulo: sobrevive entre requisições "quentes")
// =====================================================================
// As credenciais vêm SOMENTE das variáveis de ambiente da Vercel (ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY).
// Nunca escreva usuário, senha ou chave de API neste arquivo.
const ODOO_URL = process.env.ODOO_URL;
const ODOO_DB = process.env.ODOO_DB;
const ODOO_USER = process.env.ODOO_USER;
const ODOO_API_KEY = process.env.ODOO_API_KEY;

import crypto from "node:crypto";

let cachedUid = null;
let uidPromise = null;
let forcedAccountIdCache = null;

// Métodos só de leitura: se o Odoo responder com página de erro (HTML), é seguro tentar de novo
const READ_METHODS = new Set(["search_read", "read", "fields_get", "search", "search_count", "read_group", "name_search", "default_get"]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function rpc(service, method, args, tentativa = 0) {
    const leitura = service === "common" || (service === "object" && READ_METHODS.has(args && args[4]));
    let status = 0, text = "";
    // Tempo limite: se o Odoo travar, devolve um erro claro antes de a Vercel matar a função (limite de 30 s),
    // que fazia o site receber uma página de erro em HTML e parecer "travado".
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), leitura ? 22000 : 26000);
    try {
        const r = await fetch(ODOO_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() }),
            signal: ctrl.signal
        });
        status = r.status;
        text = await r.text();
    } catch (e) {
        const estourou = e && e.name === "AbortError";
        // não repete quando estourou o tempo (repetir passaria do limite da função)
        if (leitura && !estourou && tentativa < 2) { await sleep(500 * (tentativa + 1)); return rpc(service, method, args, tentativa + 1); }
        throw new Error(estourou ? "O Odoo demorou demais para responder. Tente novamente em instantes." : "Não foi possível conectar ao Odoo: " + e.message);
    } finally {
        clearTimeout(timer);
    }
    try {
        return JSON.parse(text);
    } catch (e) {
        // o Odoo devolveu uma página HTML (instabilidade/limite momentâneo) em vez de JSON
        if (leitura && tentativa < 2) { await sleep(500 * (tentativa + 1)); return rpc(service, method, args, tentativa + 1); }
        throw new Error("O Odoo respondeu com uma página de erro (HTTP " + status + ") em vez de dados. Tente novamente em instantes.");
    }
}

// Autentica UMA vez e reaproveita o uid (antes eram 2 chamadas ao Odoo a cada clique)
function getUid() {
    if (cachedUid) return Promise.resolve(cachedUid);
    if (!uidPromise) {
        uidPromise = rpc("common", "authenticate", [ODOO_DB, ODOO_USER, ODOO_API_KEY, {}])
            .then(d => { if (d.result) cachedUid = d.result; return d.result; })
            .finally(() => { uidPromise = null; });
    }
    return uidPromise;
}

const execute = (model, method, args, kwargs = {}) =>
    rpc("object", "execute_kw", [ODOO_DB, cachedUid, ODOO_API_KEY, model, method, args, kwargs]).then(d => {
        if (d.error) {
            const errData = d.error.data || {};
            const msg = errData.message || errData.debug || d.error.message || `Erro desconhecido do Odoo ao chamar ${model}.${method}`;
            throw new Error(msg);
        }
        return d.result;
    });

// Cache em memória para listas que quase não mudam (condições de pagamento, armazéns, locais, produtos...)
const _cache = new Map();
function cached(key, ttlMs, fn) {
    const hit = _cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.p;
    const p = fn().catch(err => { _cache.delete(key); throw err; });
    _cache.set(key, { p, exp: Date.now() + ttlMs });
    return p;
}
// Tela de Produtos: tipo "Mercadorias" (consu) + caixa "Vendas" marcada
const PRODUCT_BASE_DOMAIN = [["type", "=", "consu"], ["sale_ok", "=", true]];
const TTL_LONG = 3 * 60 * 1000;
const TTL_PRODUCTS = 20 * 1000;
const lookups = {
    paymentTerms: () => cached("payment_terms", TTL_LONG, () => execute("account.payment.term", "search_read", [[]], { fields: ["id", "name"] })),
    warehouses: () => cached("warehouses", TTL_LONG, () => execute("stock.warehouse", "search_read", [[]], { fields: ["id", "name", "code"] })),
    saleProducts: () => cached("sale_products", TTL_PRODUCTS, () => execute("product.product", "search_read", [[["sale_ok", "=", true]]], { fields: ["id", "display_name", "list_price"] })),
    locations: () => cached("locations", TTL_LONG, () => execute("stock.location", "search_read", [[["usage", "=", "internal"]]], { fields: ["id", "complete_name"], limit: 200 })),
    transferProducts: () => cached("transfer_products", TTL_PRODUCTS, () => execute("product.product", "search_read", [[["sale_ok", "=", true], ["type", "in", ["consu", "product"]]]], { fields: ["id", "display_name", "uom_id"], limit: 200 })),
    journals: () => cached("journals", TTL_LONG, () => execute("account.journal", "search_read", [[["type", "in", ["bank", "cash"]]]], { fields: ["id", "name", "type", "default_account_id"] })),
    internalPickingTypes: () => cached("picking_types_internal", TTL_LONG, () => execute("stock.picking.type", "search_read", [[["code", "=", "internal"]]], { fields: ["id", "name", "default_location_src_id", "default_location_dest_id"] }))
};

// ---- Contagem geral de estoque (feita no app mobile): enquanto alguém conta, o local não vende ----
const MSG_ESTOQUE_EM_CONTAGEM = "O estoque deste local está sendo ajustado agora. Tente novamente em alguns minutos.";
async function lerContagem(locId) {
    try {
        const t = await execute("ir.config_parameter", "get_param", ["deuris.contagem_estoque." + Number(locId)]);
        if (!t) return null;
        const c = JSON.parse(String(t));
        return c && c.ate > Date.now() ? c : null;     // vencida = liberada
    } catch (e) { return null; }
}
// Devolve a mensagem de bloqueio se o estoque do armazém estiver em contagem (senão null). Falha de leitura nunca derruba a venda.
async function estoqueEmContagem(warehouseId) {
    try {
        const wid = Number(warehouseId);
        if (!wid) return null;
        const locId = await cached("lot_stock_wh_" + wid, 10 * 60 * 1000, async () => {
            const w = await execute("stock.warehouse", "read", [[wid]], { fields: ["lot_stock_id"] });
            return w && w[0] && Array.isArray(w[0].lot_stock_id) ? w[0].lot_stock_id[0] : 0;
        });
        return locId && (await lerContagem(locId)) ? MSG_ESTOQUE_EM_CONTAGEM : null;
    } catch (e) { return null; }
}


// Contas de caixa/banco (mesmo critério da tela Financeiro), incluindo as de saldo zero
// (guardada por 1 min: era consultada de novo a cada pagamento/crédito/extrato; qualquer gravação limpa esse cache)
function getCashBankAccounts() {
    return cached("cash_accounts", 60 * 1000, async () => {
        const accounts = await execute("account.account", "search_read", [[["account_type", "in", ["asset_cash", "bank_and_cash"]]]], {
            fields: ["id", "code", "name"],
            order: "code asc",
            limit: 200
        });
        return accounts || [];
    });
}

// Contas "Banco e caixa" que estão ATIVAS (campo "Ativo" do plano de contas), em ordem alfabética
async function getActiveCashBankAccounts() {
    const domain = [["account_type", "in", ["asset_cash", "bank_and_cash"]]];
    try {
        const defs = await cached("fields_account.account_active", TTL_LONG, () => execute("account.account", "fields_get", [], { attributes: ["type"] }));
        if (defs && defs.active) domain.push(["active", "=", true]);
        else if (defs && defs.deprecated) domain.push(["deprecated", "=", false]);
    } catch (e) { /* sem o campo: o filtro padrão do Odoo já esconde as arquivadas */ }
    const accounts = await execute("account.account", "search_read", [domain], { fields: ["id", "code", "name"], order: "name asc", limit: 200 });
    return accounts || [];
}

// Contas para pagamento de fatura: SOMENTE contas do tipo "Banco e caixa" (plano de contas).
// O Odoo registra o pagamento por diário, então cada conta é ligada ao diário que a usa como conta padrão.
async function getPaymentAccounts() {
    const [accounts, journals] = await Promise.all([getCashBankAccounts(), lookups.journals()]);
    const journalByAccount = {};
    (journals || []).forEach(j => {
        const accId = Array.isArray(j.default_account_id) ? j.default_account_id[0] : j.default_account_id;
        if (accId && !journalByAccount[accId]) journalByAccount[accId] = j;
    });
    return accounts.map(a => {
        const j = journalByAccount[a.id];
        return { id: j ? j.id : null, account_id: a.id, code: a.code, name: a.name, has_journal: !!j };
    });
}

// Observações do pedido (campo "note" do Odoo, que é HTML): o painel trabalha com texto simples.
function observacaoParaHtml(texto) {
    const t = String(texto || "").replace(/\r\n/g, "\n").trim();
    if (!t) return false;
    const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return t.split("\n").map(l => "<p>" + (l.trim() ? esc(l) : "<br>") + "</p>").join("");
}
function observacaoParaTexto(html) {
    if (!html) return "";
    return String(html)
        .replace(/<\s*br\s*\/?>/gi, "\n")
        .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

// Saldo atual (itens lançados) de cada conta, mesma base da tela Financeiro: { [accountId]: saldo }
async function getSaldosContas(accountIds) {
    const saldo = {};
    if (!accountIds || accountIds.length === 0) return saldo;
    // mesmo cálculo da tela Financeiro: soma dos itens lançados; se falhar, usa o saldo atual da própria conta
    try {
        const groups = await execute("account.move.line", "read_group", [
            [["account_id", "in", accountIds], ["parent_state", "=", "posted"]]
        ], { groupby: ["account_id"], fields: ["balance"] });
        (groups || []).forEach(g => {
            if (Array.isArray(g.account_id) && g.balance !== undefined && g.balance !== null) saldo[g.account_id[0]] = Number(g.balance) || 0;
        });
    } catch (e) { /* cai no saldo atual da conta abaixo */ }
    const faltam = accountIds.filter(id => saldo[id] === undefined);
    if (faltam.length > 0) {
        const contas = await execute("account.account", "read", [faltam], { fields: ["current_balance"] }).catch(() => []);
        (contas || []).forEach(c => { saldo[c.id] = Number(c.current_balance) || 0; });
    }
    return saldo;
}

// Diário "Transferências" (código TRF)
async function getTransferJournal() {
    const journals = await execute("account.journal", "search_read", [["|", ["name", "=", "Transferências"], ["code", "=", "TRF"]]], {
        fields: ["id", "name", "code"],
        limit: 5
    });
    if (!journals || journals.length === 0) return null;
    return journals.find(j => j.name === "Transferências") || journals[0];
}

// Remove de um objeto os campos que não existem naquele modelo do Odoo (evita "Invalid field ..." entre versões)
async function onlyExistingFields(model, vals) {
    try {
        const defs = await cached("fields_" + model, TTL_LONG, () => execute(model, "fields_get", [], { attributes: ["type"] }));
        const out = {};
        for (const k of Object.keys(vals)) {
            if (vals[k] === undefined) continue;
            if (defs && defs[k]) out[k] = vals[k];
            else console.warn("Campo ignorado (não existe em " + model + "):", k);
        }
        return out;
    } catch (e) {
        return vals;
    }
}

// ---------------------------------------------------------------------
// SOMAS FEITAS PELO PRÓPRIO ODOO (read_group)
// Antes, os relatórios baixavam até 50.000 linhas de venda (ou 10.000 registros de estoque) e somavam aqui em JavaScript.
// Agora o Odoo devolve a soma já pronta, uma linha por produto. Se por algum motivo ele recusar (versão diferente,
// campo sem agrupamento), cai automaticamente no jeito antigo, então nada deixa de funcionar.
// ---------------------------------------------------------------------
const idDe = v => Array.isArray(v) ? v[0] : v;
const arred2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// "hoje" no horário de Manaus (UTC-4, sem horário de verão). O servidor roda em UTC: depois das 20h em Manaus
// a data UTC já é a do dia seguinte, e itens que vencem hoje passariam a contar como vencidos.
const hojeManaus = () => new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 10);

// Confere quantidade, preço e desconto vindos do painel (antes aceitava texto, quantidade negativa e desconto acima de 100%)
function erroNasLinhas(linhas, exigirPreco) {
    for (const l of (linhas || [])) {
        if (!l) continue;
        const qtd = String(l.qty == null ? "" : l.qty).trim() === "" ? NaN : Number(l.qty);
        if (!Number.isFinite(qtd) || qtd < 0) return "Quantidade inválida em um dos produtos.";
        if (exigirPreco && !Number.isFinite(Number(l.price))) return "Preço inválido em um dos produtos.";
        const desc = (l.discount == null || l.discount === "") ? 0 : Number(l.discount);
        if (!Number.isFinite(desc) || desc < 0 || desc > 100) return "Desconto inválido (use de 0% a 100%).";
    }
    return null;
}

// Pagamentos já recebidos pelo servidor (identificador enviado pelo painel): se o MESMO envio chegar de novo
// (clique duplo, reenvio), devolve o resultado anterior em vez de lançar o pagamento outra vez.
const _pagamentosRecentes = new Map();
function limparPagamentosRecentes() {
    if (_pagamentosRecentes.size < 200) return;
    const agora = Date.now();
    for (const [k, v] of _pagamentosRecentes) { if (v.exp < agora) _pagamentosRecentes.delete(k); }
}

// Quantidade e valor líquido vendidos, somados por TEMPLATE de produto: { qty: {tid: n}, net: {tid: n} }
async function vendasPorTemplate(lineDomain) {
    try {
        // agrupa por variante (product_id é gravado no banco; product_template_id não) e depois junta no template
        const grupos = await execute("sale.order.line", "read_group",
            [lineDomain, ["product_uom_qty:sum", "price_subtotal:sum"], ["product_id"]], { lazy: false });
        const pids = (grupos || []).map(g => idDe(g.product_id)).filter(Boolean);
        const prods = pids.length
            ? await execute("product.product", "read", [pids], { fields: ["product_tmpl_id"], context: { active_test: false } })
            : [];
        const tmplDe = {};
        (prods || []).forEach(p => { tmplDe[p.id] = idDe(p.product_tmpl_id); });
        const qty = {}, net = {};
        (grupos || []).forEach(g => {
            const tid = tmplDe[idDe(g.product_id)];
            if (!tid) return;
            qty[tid] = (qty[tid] || 0) + (Number(g.product_uom_qty) || 0);
            net[tid] = (net[tid] || 0) + (Number(g.price_subtotal) || 0);
        });
        return { qty, net };
    } catch (e) {
        console.warn("read_group de vendas indisponível, usando a busca linha a linha:", e.message);
    }
    const lines = await execute("sale.order.line", "search_read", [lineDomain], {
        fields: ["product_template_id", "product_uom_qty", "price_subtotal"],
        limit: 50000
    });
    const qty = {}, net = {};
    (lines || []).forEach(l => {
        const tid = idDe(l.product_template_id);
        if (!tid) return;
        qty[tid] = (qty[tid] || 0) + (Number(l.product_uom_qty) || 0);
        net[tid] = (net[tid] || 0) + (Number(l.price_subtotal) || 0);
    });
    return { qty, net };
}

// Estoque físico de um local (e sublocais) somado por produto: { [product_id]: quantidade }
async function estoquePorProduto(rootLoc) {
    const domain = [
        ["location_id", "child_of", rootLoc],
        ["location_id.usage", "=", "internal"],
        ["quantity", ">", 0]
    ];
    const porProduto = {};
    try {
        const grupos = await execute("stock.quant", "read_group", [domain, ["quantity:sum"], ["product_id"]], { lazy: false });
        (grupos || []).forEach(g => {
            const pid = idDe(g.product_id);
            if (pid) porProduto[pid] = (porProduto[pid] || 0) + (Number(g.quantity) || 0);
        });
        return porProduto;
    } catch (e) {
        console.warn("read_group de estoque indisponível, usando a busca registro a registro:", e.message);
    }
    for (const k of Object.keys(porProduto)) delete porProduto[k];
    const quants = await execute("stock.quant", "search_read", [domain], { fields: ["product_id", "quantity"], limit: 10000 });
    (quants || []).forEach(q => {
        const pid = idDe(q.product_id);
        if (pid) porProduto[pid] = (porProduto[pid] || 0) + q.quantity;
    });
    return porProduto;
}


// =====================================================================
// PROMOÇÕES DE PREÇO COM DATA (aplica no início e devolve o preço original no fim)
// =====================================================================
// As promoções ficam guardadas no próprio Odoo (parâmetro do sistema "deuris.promocoes", em JSON).
// Regra de ouro: o preço cadastrado no produto é sempre o "original". Se alguém editar o preço direto no cadastro
// durante a promoção, esse valor passa a ser o original e o sistema NÃO o sobrescreve no fim.
const PROMO_CHAVE = "deuris.promocoes";
const PROMO_TZ = process.env.PROMO_TZ || "America/Manaus";
const PROMO_MODOS = new Set(["pct_mais", "pct_menos", "val_mais", "val_menos", "fixo"]);
const promoHoje = () => new Intl.DateTimeFormat("en-CA", { timeZone: PROMO_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const promoCalc = (atual, modo, v) => {
    atual = Number(atual) || 0; v = Number(v) || 0;
    let n;
    if (modo === "pct_mais") n = atual * (1 + v / 100);
    else if (modo === "pct_menos") n = atual * (1 - v / 100);
    else if (modo === "val_mais") n = atual + v;
    else if (modo === "val_menos") n = atual - v;
    else n = v;
    return Math.round(n * 100) / 100;
};
const promoIgual = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

async function promoLer() {
    try {
        const t = await execute("ir.config_parameter", "get_param", [PROMO_CHAVE]);
        const arr = t ? JSON.parse(t) : [];
        return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
}
async function promoGravar(lista) {
    await execute("ir.config_parameter", "set_param", [PROMO_CHAVE, JSON.stringify(lista)]);
}
function promoLimparCaches() {
    for (const k of ["sale_products", "transfer_products", "product_categories"]) _cache.delete(k);
}

// devolve o preço original dos itens aplicados (só se o preço atual ainda é o da promoção)
async function promoDevolver(promo, motivo) {
    const aplicados = promo.itens.filter(i => i.aplicado && !i.devolvido);
    if (!aplicados.length) return;
    const atuais = await execute("product.template", "read", [aplicados.map(i => i.id), ["list_price"]]);
    const porId = {}; (atuais || []).forEach(r => { porId[r.id] = r.list_price; });
    for (const it of aplicados) {
        try {
            if (porId[it.id] === undefined) { it.nota = "produto não encontrado"; it.devolvido = true; continue; }
            if (promoIgual(porId[it.id], it.novo)) {
                await execute("product.template", "write", [[it.id], { list_price: it.orig }]);
                it.nota = "voltou para " + it.orig.toFixed(2);
            } else {
                it.nota = "preço foi editado no cadastro (" + Number(porId[it.id]).toFixed(2) + "): mantido";
            }
            it.devolvido = true;
        } catch (e) { it.nota = "erro ao devolver: " + e.message; }
    }
    promoLimparCaches();
}

// aplica o preço promocional nos itens (o preço atual no momento do início é o "original")
async function promoAplicar(promo, outras) {
    const ids = promo.itens.filter(i => !i.aplicado && !i.pulado).map(i => i.id);
    if (!ids.length) return;
    const atuais = await execute("product.template", "read", [ids, ["list_price"]]);
    const porId = {}; (atuais || []).forEach(r => { porId[r.id] = r.list_price; });
    const emOutra = new Set();
    outras.forEach(o => { if (o.status === "ativa") o.itens.forEach(i => { if (i.aplicado && !i.devolvido) emOutra.add(i.id); }); });
    for (const it of promo.itens) {
        if (it.aplicado || it.pulado) continue;
        try {
            if (porId[it.id] === undefined) { it.pulado = true; it.nota = "produto não encontrado"; continue; }
            if (emOutra.has(it.id)) { it.pulado = true; it.nota = "já está em outra promoção ativa"; continue; }
            const novo = promoCalc(porId[it.id], promo.modo, it.valor);
            if (!(novo >= 0)) { it.pulado = true; it.nota = "preço ficaria negativo"; continue; }
            it.orig = Number(porId[it.id]);
            it.novo = novo;
            await execute("product.template", "write", [[it.id], { list_price: novo }]);
            it.aplicado = true;
            it.nota = "";
        } catch (e) { it.pulado = true; it.nota = "erro ao aplicar: " + e.message; }
    }
    promoLimparCaches();
}

let promoRodando = null;
// confere as datas e aplica/devolve o que for preciso. É seguro chamar várias vezes (só age quando a data pede).
function processarPromocoes() {
    if (promoRodando) return promoRodando;
    promoRodando = (async () => {
        const hoje = promoHoje();
        const lista = await promoLer();
        let mudou = false;
        // 1º as que terminam (assim uma promoção que começa no dia seguinte a outra encontra os preços já devolvidos)
        for (const pr of lista) {
            if (pr.status === "ativa" && hoje > pr.fim) {
                await promoDevolver(pr); pr.status = "encerrada"; pr.encerradaEm = hoje; mudou = true; await promoGravar(lista);
            } else if (pr.status === "agendada" && hoje > pr.fim) {
                pr.status = "encerrada"; pr.encerradaEm = hoje; pr.nota = "o período passou sem a promoção ser aplicada"; mudou = true; await promoGravar(lista);
            }
        }
        for (const pr of lista) {
            if (pr.status === "agendada" && hoje >= pr.inicio && hoje <= pr.fim) {
                pr.status = "ativa"; pr.iniciadaEm = hoje;
                await promoGravar(lista); // marca antes de mexer nos preços (evita aplicar duas vezes)
                await promoAplicar(pr, lista.filter(o => o !== pr));
                mudou = true; await promoGravar(lista);
            }
        }
        return { lista, mudou };
    })().finally(() => { promoRodando = null; });
    return promoRodando;
}

// mais tempo para a função na Vercel (a 1ª chamada "fria" + login no Odoo + consultas podia estourar o limite e devolver uma página HTML de erro)
export const config = { maxDuration: 30 };

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
    res.setHeader(
        'Access-Control-Allow-Headers',
        'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
    );

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    // Tarefa agendada da Vercel (vercel.json): roda todo dia e aplica/devolve os preços das promoções
    if (req.method === 'GET' && req.query && req.query.cron === 'promocoes') {
        const segredo = process.env.CRON_SECRET;
        if (segredo && req.headers['authorization'] !== 'Bearer ' + segredo) return res.status(401).json({ error: 'não autorizado' });
        try {
            const r = await processarPromocoes();
            return res.status(200).json({ ok: true, hoje: promoHoje(), promocoes: r.lista.length, mudou: r.mudou });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    }

    // Falta alguma credencial na Vercel: avisa com clareza em vez de falhar de forma misteriosa
    const faltando = ['ODOO_URL', 'ODOO_DB', 'ODOO_USER', 'ODOO_API_KEY'].filter(k => !process.env[k]);
    if (faltando.length > 0) {
        return res.status(500).json({ error: 'Configuração incompleta no servidor: falta(m) a(s) variável(is) de ambiente ' + faltando.join(', ') + ' na Vercel.' });
    }

    let body;
    try {
        body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    } catch (e) {
        return res.status(400).json({ error: "Requisição inválida." });
    }
    const action = body.action || "get_products";
    // qualquer ação que grava algo limpa as listas em cache deste servidor
    // (mantém o cache da estrutura dos modelos "fields_*": ela não muda com uma gravação, e refazê-la deixava cada gravação mais lenta;
    //  e as ações só de consulta, como a prévia de reversão, também não precisam limpar nada)
    if (!/^(get_|search_|preview_)/.test(action)) {
        for (const k of _cache.keys()) { if (!k.startsWith("fields_")) _cache.delete(k); }
    }

    try {
        const uid = await getUid();

        if (!uid) {
            return res.status(401).json({ error: "Falha na autenticação com o Odoo." });
        }

        // Encontra o tipo de operação de "Transferência Interna" correspondente ao local de origem
        // (mesma lógica que o próprio Odoo usa para preencher "Tipo de operação" automaticamente)
        const resolveInternalPickingType = async (locationId) => {
            const types = await lookups.internalPickingTypes();
            if (!types || types.length === 0) return null;
            if (locationId) {
                const match = types.find(t => Array.isArray(t.default_location_src_id) && t.default_location_src_id[0] === Number(locationId));
                if (match) return match;
            }
            return types[0];
        };

        // Força todas as linhas de produto de uma fatura a usarem sempre a mesma conta contábil,
        // sem que isso precise aparecer/ser escolhido na tela do nosso site
        const FORCED_INVOICE_ACCOUNT_CODE = "3.01.01.01.01.04";
        const resolveForcedAccountId = async () => {
            if (forcedAccountIdCache) return forcedAccountIdCache;
            const accs = await execute("account.account", "search_read", [[["code", "=", FORCED_INVOICE_ACCOUNT_CODE]]], { fields: ["id"] });
            if (accs && accs.length > 0) {
                forcedAccountIdCache = accs[0].id;
                return forcedAccountIdCache;
            }
            return null;
        };
        // Conta a receber padrão dos clientes NOVOS: 1.01.02.02.01 (Duplicatas a Receber)
        const CONTA_RECEBER_CLIENTE_NOVO = "1.01.02.02.01";
        const criarClienteComContaReceber = async (vals) => {
            let contaId = null;
            try {
                contaId = await cached("conta_receber_cliente_novo", TTL_LONG, async () => {
                    const a = await execute("account.account", "search_read", [[["code", "=", CONTA_RECEBER_CLIENTE_NOVO]]], { fields: ["id"], limit: 1 });
                    return a && a[0] ? a[0].id : 0;
                });
            } catch (e) { contaId = null; }
            if (contaId) {
                try { return await execute("res.partner", "create", [{ ...vals, property_account_receivable_id: contaId }]); }
                catch (e) { /* se o Odoo recusar a conta, cria o cliente como antes */ }
            }
            return await execute("res.partner", "create", [vals]);
        };
        const applyForcedAccountToInvoice = async (invoiceId) => {
            return; // conta da fatura = conta do produto (sem forçar)
            // (código abaixo mantido só como referência do que foi desligado)
            const accountId = await resolveForcedAccountId();
            if (!accountId) return;
            const lines = await execute("account.move.line", "search_read", [[["move_id", "=", invoiceId], ["display_type", "=", "product"], ["account_id", "!=", accountId]]], { fields: ["id"] });
            const ids = (lines || []).map(l => l.id);
            if (ids.length > 0) {
                await execute("account.move.line", "write", [ids, { account_id: accountId }]);
            }
        };

        // Gera a fatura (rascunho) usando o assistente "Criar fatura" do Odoo.
        // Métodos privados (que começam com "_", como sale.order._create_invoices) são bloqueados
        // pelo Odoo via API externa; o assistente usa só métodos públicos e faz o mesmo trabalho.
        const criarFaturasDoPedido = async (orderId) => {
            const oid = Number(orderId);
            const ctx = { active_model: "sale.order", active_id: oid, active_ids: [oid] };

            const antes = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids"] });
            const idsAntes = (antes && antes[0] && antes[0].invoice_ids) || [];

            const wizardId = await execute("sale.advance.payment.inv", "create", [{ advance_payment_method: "delivered" }], { context: ctx });
            await execute("sale.advance.payment.inv", "create_invoices", [[wizardId]], { context: ctx });

            const depois = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids"] });
            const idsDepois = (depois && depois[0] && depois[0].invoice_ids) || [];
            return idsDepois.filter(id => !idsAntes.includes(id));
        };

        // Bloqueia/desbloqueia as entregas CONCLUÍDAS de um pedido (botões "Trancar"/"Desbloquear" da entrega).
        // Entrega desbloqueada = dá para editar produtos e quantidades da entrega pelo pedido de venda.
        const definirBloqueioEntregas = async (orderId, bloquear) => {
            const entregas = await execute("stock.picking", "search_read", [[
                ["sale_id", "=", Number(orderId)], ["state", "=", "done"], ["picking_type_code", "=", "outgoing"]
            ]], { fields: ["id", "is_locked"] });
            for (const e of (entregas || [])) {
                if (!!e.is_locked === !!bloquear) continue;
                try {
                    await execute("stock.picking", "write", [[e.id], { is_locked: !!bloquear }]);
                } catch (err) {
                    await execute("stock.picking", "action_toggle_is_locked", [[e.id]]);
                }
            }
        };

        // Trava/destrava o PEDIDO DE VENDA (botões "Travar"/"Destravar" do Odoo).
        // Pedido destravado = dá para adicionar/excluir produtos e mudar quantidades.
        const definirBloqueioPedido = async (orderId, bloquear) => {
            const oid = Number(orderId);
            const st = await execute("sale.order", "read", [[oid]], { fields: ["state"] });
            if (!st || !st[0] || st[0].state === "cancel" || st[0].state === "draft" || st[0].state === "sent") return;

            let atual;
            let usaCampo = true;
            try {
                // Odoo 17.2+/18/19: campo "locked" (o estado continua "Pedido de venda")
                const r = await execute("sale.order", "read", [[oid]], { fields: ["locked"] });
                atual = !!(r && r[0] && r[0].locked);
            } catch (e) {
                // Odoo mais antigo: pedido travado = estado "done"
                usaCampo = false;
                atual = st[0].state === "done";
            }
            if (atual === !!bloquear) return;

            if (usaCampo) {
                try {
                    await execute("sale.order", "write", [[oid], { locked: !!bloquear }]);
                } catch (e) {
                    await execute("sale.order", bloquear ? "action_lock" : "action_unlock", [[oid]]);
                }
            } else {
                await execute("sale.order", bloquear ? "action_done" : "action_unlock", [[oid]]);
            }
        };

        // Regra: entrega e pedido desbloqueados enquanto a fatura não estiver paga; trancada quando todas as
        // faturas (não canceladas) do pedido estiverem pagas.
        const sincronizarBloqueioEntregas = async (invoiceId) => {
            const pedidos = await execute("sale.order", "search_read", [[["invoice_ids", "in", [Number(invoiceId)]]]], { fields: ["id", "invoice_ids", "state"] });
            for (const ped of (pedidos || [])) {
                if (ped.state === "cancel") continue;
                const faturas = await execute("account.move", "search_read", [[["id", "in", ped.invoice_ids], ["state", "!=", "cancel"]]], { fields: ["id", "payment_state"] });
                const pago = (faturas || []).length > 0 && faturas.every(f => f.payment_state === "paid" || f.payment_state === "in_payment");
                await definirBloqueioEntregas(ped.id, pago);
                await definirBloqueioPedido(ped.id, pago);
            }
        };

        // Faturas ligadas a um pagamento (para atualizar o bloqueio quando o pagamento muda)
        const faturasDoPagamento = async (paymentId) => {
            try {
                const p = await execute("account.payment", "read", [[Number(paymentId)]], { fields: ["reconciled_invoice_ids"] });
                return (p && p[0] && p[0].reconciled_invoice_ids) || [];
            } catch (e) { return []; }
        };
        const sincronizarPorPagamento = async (invoiceIds) => {
            for (const id of (invoiceIds || [])) {
                try { await sincronizarBloqueioEntregas(id); } catch (e) { /* melhor esforço */ }
            }
        };

        // Valida um picking e responde às janelas de confirmação do Odoo (ex.: criar pendência)
        const validarPickingComAssistentes = async (pickingId) => {
            const vr = await execute("stock.picking", "button_validate", [[Number(pickingId)]], { context: { skip_sms: true } });
            if (vr && typeof vr === "object" && vr.res_model) {
                const wctx = Object.assign({}, vr.context || {}, { skip_sms: true });
                const wid = await execute(vr.res_model, "create", [{}], { context: wctx });
                const metodo = vr.res_model === "stock.backorder.confirmation" ? "process_cancel_backorder" : "process";
                await execute(vr.res_model, metodo, [[wid]], { context: wctx });
            }
            // confere se a entrega realmente concluiu (o Odoo pode abrir uma janela e não concluir, ex.: falta de estoque)
            const chk = await execute("stock.picking", "read", [[Number(pickingId)]], { fields: ["name", "state"] });
            if (!chk || !chk[0] || chk[0].state !== "done") {
                throw new Error("a operação " + ((chk && chk[0] && chk[0].name) || "#" + pickingId) + " não foi concluída (situação: " + ((chk && chk[0] && chk[0].state) || "desconhecida") + "). Confira o estoque disponível.");
            }
        };

        // Mantém UMA ÚNICA entrega por pedido, sempre igual às linhas do pedido (produto e quantidade).
        // 1) cancela entregas extras que o Odoo cria ao aumentar/adicionar itens;
        // 2) ajusta a entrega concluída (desbloqueada): muda quantidades, inclui produtos novos, tira os removidos.
        const sincronizarEntregaComPedido = async (orderId) => {
            const oid = Number(orderId);
            const avisos = [];

            // 1) entregas extras pendentes
            const pendentes = await execute("stock.picking", "search_read", [[
                ["sale_id", "=", oid], ["picking_type_code", "=", "outgoing"], ["state", "not in", ["done", "cancel"]]
            ]], { fields: ["id", "name"] });
            for (const p of (pendentes || [])) {
                try {
                    await execute("stock.picking", "action_cancel", [[p.id]]);
                } catch (e) {
                    avisos.push("Não foi possível cancelar a entrega extra " + p.name + ": " + e.message);
                }
            }

            // 2) entrega principal (a concluída mais antiga)
            const feitas = await execute("stock.picking", "search_read", [[
                ["sale_id", "=", oid], ["picking_type_code", "=", "outgoing"], ["state", "=", "done"]
            ]], { fields: ["id", "name", "location_id", "location_dest_id", "picking_type_id", "is_locked"], order: "id asc" }).catch(() => []);
            if (!feitas || feitas.length === 0) {
                avisos.push("O pedido não tem entrega concluída para ajustar. Confira a entrega no Odoo.");
                return avisos;
            }
            const principal = feitas[0];
            if (feitas.length > 1) {
                avisos.push("Este pedido tem mais de uma entrega concluída; só a " + principal.name + " foi ajustada.");
            }
            try { await definirBloqueioEntregas(oid, false); } catch (e) { /* segue mesmo assim */ }

            const linhas = await execute("sale.order.line", "search_read", [[["order_id", "=", oid], ["display_type", "=", false]]], { fields: ["id", "product_id", "product_uom_qty"] });
            const movimentos = await execute("stock.move", "search_read", [[["picking_id", "=", principal.id], ["state", "!=", "cancel"]]], { fields: ["id", "product_id", "product_uom_qty", "quantity", "state", "sale_line_id"] });

            const idsLinhas = (linhas || []).map(l => l.id);
            const novas = [];

            for (const l of (linhas || [])) {
                const qtd = Number(l.product_uom_qty);
                const mv = (movimentos || []).find(m => Array.isArray(m.sale_line_id) && m.sale_line_id[0] === l.id);
                const nomeProd = Array.isArray(l.product_id) ? l.product_id[1] : "";
                if (!mv) { novas.push(l); continue; }
                if (Number(mv.product_uom_qty) === qtd && Number(mv.quantity) === qtd) continue;
                try {
                    try {
                        await execute("stock.move", "write", [[mv.id], { product_uom_qty: qtd, quantity: qtd }]);
                    } catch (e1) {
                        await execute("stock.move", "write", [[mv.id], { product_uom_qty: qtd }]);
                        await execute("stock.move", "write", [[mv.id], { quantity: qtd }]);
                    }
                } catch (e) {
                    // a quantidade da entrega já foi espelhada antes da alteração do pedido; erro aqui é ignorado
                    console.warn("Ajuste de quantidade na entrega ignorado (" + nomeProd + "): " + e.message);
                }
            }

            // produtos que saíram do pedido: retira da entrega (ou zera, se o Odoo não deixar excluir)
            const orfaos = (movimentos || []).filter(m => !(Array.isArray(m.sale_line_id) && idsLinhas.includes(m.sale_line_id[0])));
            for (const m of orfaos) {
                const nome = Array.isArray(m.product_id) ? m.product_id[1] : "";
                try {
                    await execute("stock.move", "unlink", [[m.id]]);
                } catch (e1) {
                    try {
                        await execute("stock.move", "write", [[m.id], { product_uom_qty: 0, quantity: 0 }]);
                    } catch (e2) {
                        avisos.push("Não foi possível retirar " + nome + " da entrega: " + e2.message);
                    }
                }
            }

            // produtos novos no pedido: entram na MESMA entrega
            if (novas.length > 0) {
                try {
                    const locOrigem = Array.isArray(principal.location_id) ? principal.location_id[0] : principal.location_id;
                    const locDestino = Array.isArray(principal.location_dest_id) ? principal.location_dest_id[0] : principal.location_dest_id;
                    const tipoId = Array.isArray(principal.picking_type_id) ? principal.picking_type_id[0] : principal.picking_type_id;
                    const novosIds = [];
                    for (const l of novas) {
                        const prodId = Array.isArray(l.product_id) ? l.product_id[0] : l.product_id;
                        const prod = await execute("product.product", "read", [[prodId]], { fields: ["uom_id", "display_name"] });
                        const uom = prod && prod[0] && Array.isArray(prod[0].uom_id) ? prod[0].uom_id[0] : null;
                        const vals = await onlyExistingFields("stock.move", {
                            picking_id: principal.id,
                            product_id: prodId,
                            product_uom_qty: Number(l.product_uom_qty),
                            product_uom: uom,
                            uom_id: uom,
                            name: prod && prod[0] ? prod[0].display_name : "",
                            location_id: locOrigem,
                            location_dest_id: locDestino,
                            picking_type_id: tipoId,
                            sale_line_id: l.id
                        });
                        novosIds.push(await execute("stock.move", "create", [vals]));
                    }
                    await execute("stock.picking", "action_confirm", [[principal.id]]);
                    await execute("stock.picking", "action_assign", [[principal.id]]).catch(() => {});
                    for (const mid of novosIds) {
                        const dem = await execute("stock.move", "read", [[mid]], { fields: ["product_uom_qty"] });
                        const q = dem && dem[0] ? dem[0].product_uom_qty : 0;
                        try {
                            await execute("stock.move", "write", [[mid], { quantity: q }]);
                        } catch (e2) {
                            await execute("stock.move", "write", [[mid], { quantity_done: q }]).catch(() => {});
                        }
                    }
                    await validarPickingComAssistentes(principal.id);
                } catch (e) {
                    avisos.push("Não foi possível incluir os produtos novos na entrega: " + e.message);
                }
            }

            // a validação pode ter trancado a entrega de novo
            try { await definirBloqueioEntregas(oid, false); } catch (e) { /* ok */ }
            return avisos;
        };

        // Coloca a data de vencimento escolhida na tela no campo "Data de vencimento" da fatura.
        // A fatura é criada sem condição de pagamento, então esse campo fica livre para receber a data.
        const aplicarVencimentoNaFatura = async (invoiceId, dueDate) => {
            if (!invoiceId || !dueDate) return;
            const f = ((await execute("account.move", "read", [[Number(invoiceId)]], { fields: ["state", "move_type", "payment_state", "amount_total", "amount_residual", "invoice_date_due"] }).catch(() => [])) || [])[0];
            if (f && faturaLancadaSemPagamento(f)) {
                if (f.invoice_date_due === dueDate) return;
                return comFaturaReaberta(Number(invoiceId), () => execute("account.move", "write", [[Number(invoiceId)], { invoice_date_due: dueDate }]));
            }
            await execute("account.move", "write", [[Number(invoiceId)], { invoice_date_due: dueDate }]);
        };

        // ---- Fatura LANÇADA na confirmação; reaberta (Provisório) só por baixo dos panos para qualquer ajuste ----
        // Só reabre fatura de venda lançada, SEM nenhum pagamento/crédito aplicado: o "Voltar para provisório" do Odoo
        // desfaz as conciliações, então fatura com pagamento nunca é reaberta.
        const faturaLancadaSemPagamento = (f) => !!f && f.state === "posted" && f.move_type === "out_invoice"
            && f.payment_state === "not_paid" && Math.abs((Number(f.amount_residual) || 0) - (Number(f.amount_total) || 0)) < 0.005;
        const CAMPOS_FATURA_ESTADO = ["id", "name", "state", "move_type", "payment_state", "amount_total", "amount_residual"];

        // Volta ao Provisório as faturas lançadas e sem pagamento do pedido. Devolve os ids reabertos.
        const reabrirFaturasLivres = async (orderId) => {
            const ped = await execute("sale.order", "read", [[Number(orderId)]], { fields: ["invoice_ids"] });
            const ids = (ped && ped[0] && ped[0].invoice_ids) || [];
            if (!ids.length) return [];
            const fats = (await execute("account.move", "search_read", [[["id", "in", ids], ["state", "=", "posted"], ["move_type", "=", "out_invoice"]]], { fields: CAMPOS_FATURA_ESTADO })) || [];
            const reabertas = [];
            for (const f of fats) {
                if (!faturaLancadaSemPagamento(f)) continue;
                await execute("account.move", "button_draft", [[f.id]]);
                reabertas.push(f.id);
            }
            return reabertas;
        };
        // Diário das faturas de venda: "VENDAS SEM NF" (registro numérico, sem valor fiscal). Só para fatura NOVA,
        // ainda provisória e nunca lançada (número "/"): uma fatura que já teve número fica no diário em que nasceu.
        const definirDiarioVendasSemNF = async (invoiceId) => {
            try {
                // "Banco destinatário" da fatura fica em branco (o Odoo novo preenche com a conta da empresa por conta própria)
                const limparBanco = async () => {
                    const b = await execute("account.move", "read", [[Number(invoiceId)]], { fields: ["state", "partner_bank_id"] });
                    if (b && b[0] && b[0].state === "draft" && b[0].partner_bank_id) await execute("account.move", "write", [[Number(invoiceId)], { partner_bank_id: false }]);
                };
                await limparBanco();
                const jId = await cached("diario_vendas_sem_nf", TTL_LONG, async () => {
                    const j = await execute("account.journal", "search_read", [[["type", "=", "sale"], ["name", "=ilike", "VENDAS SEM NF"]]], { fields: ["id"], limit: 1 });
                    return j && j[0] ? j[0].id : 0;
                });
                if (!jId) return;
                const f = await execute("account.move", "read", [[Number(invoiceId)]], { fields: ["state", "name", "journal_id"] });
                if (!f || !f[0] || f[0].state !== "draft" || (f[0].name && f[0].name !== "/")) return;
                if (Array.isArray(f[0].journal_id) && f[0].journal_id[0] === jId) return;
                await execute("account.move", "write", [[Number(invoiceId)], { journal_id: jId }]);
                await limparBanco();
                await applyForcedAccountToInvoice(Number(invoiceId)); // trocar o diário pode refazer a conta das linhas
            } catch (e) { console.warn("diário VENDAS SEM NF não aplicado:", e.message); }
        };
        // Lança de novo as faturas reabertas. Devolve avisos (texto) das que não puderam ser relançadas.
        const relancarFaturas = async (ids) => {
            const avisos = [];
            for (const id of (ids || [])) {
                try {
                    const st = await execute("account.move", "read", [[id]], { fields: ["state", "name"] });
                    if (st && st[0] && st[0].state === "draft") { await definirDiarioVendasSemNF(id); await execute("account.move", "action_post", [[id]]); }
                } catch (e) {
                    avisos.push("A fatura ficou Provisória (não foi possível lançá-la de novo): " + e.message);
                }
            }
            return avisos;
        };
        // Roda a edição com a fatura Provisória; se estava lançada (sem pagamento), reabre antes e relança depois.
        const comFaturaReaberta = async (invoiceId, fn) => {
            const f = ((await execute("account.move", "read", [[Number(invoiceId)]], { fields: CAMPOS_FATURA_ESTADO })) || [])[0];
            if (!f) throw new Error("Fatura não encontrada.");
            if (f.state === "draft") return await fn();
            if (!faturaLancadaSemPagamento(f)) throw new Error("Só é possível alterar uma fatura sem pagamento.");
            await execute("account.move", "button_draft", [[f.id]]);
            let resultado, erro = null;
            try { resultado = await fn(); } catch (e) { erro = e; }
            const avisos = await relancarFaturas([f.id]);
            if (erro) throw erro;
            if (avisos.length) throw new Error(avisos[0]);
            return resultado;
        };
        // Lança uma fatura recém-criada (na confirmação). Devolve null se lançou, ou o texto do aviso.
        const lancarFaturaNova = async (invoiceId) => {
            try {
                const st = await execute("account.move", "read", [[Number(invoiceId)]], { fields: ["state"] });
                if (st && st[0] && st[0].state === "draft") {
                    await definirDiarioVendasSemNF(invoiceId);
                    await execute("account.move", "action_post", [[Number(invoiceId)]]);
                }
                return null;
            } catch (e) { return e.message; }
        };

        // Coloca a data de "Lançamento" escolhida na tela no campo "Data da fatura" (invoice_date) da fatura provisória.
        const aplicarDataNaFatura = async (invoiceId, invoiceDate) => {
            if (!invoiceId || !invoiceDate) return;
            await execute("account.move", "write", [[Number(invoiceId)], { invoice_date: invoiceDate }]);
        };

        // "Data da fatura" = data do pedido (no fuso da loja), sempre. Só faturas provisórias podem ter a data mudada;
        // devolve avisos para as já lançadas que estejam com data diferente.
        const dataLocalDoPedido = async (orderId) => {
            const ped = await execute("sale.order", "read", [[Number(orderId)]], { fields: ["date_order", "invoice_ids"] });
            const o = ped && ped[0];
            if (!o || !o.date_order) return { dia: null, ids: [] };
            const dia = new Intl.DateTimeFormat("en-CA", { timeZone: PROMO_TZ, year: "numeric", month: "2-digit", day: "2-digit" })
                .format(new Date(String(o.date_order).replace(" ", "T") + "Z"));
            return { dia, ids: o.invoice_ids || [] };
        };
        const sincronizarDataDaFatura = async (orderId) => {
            const avisos = [];
            const { dia, ids } = await dataLocalDoPedido(orderId);
            if (!dia || !ids.length) return avisos;
            const faturas = (await execute("account.move", "search_read", [[["id", "in", ids], ["state", "!=", "cancel"]]], { fields: [...CAMPOS_FATURA_ESTADO, "invoice_date"] })) || [];
            for (const f of faturas) {
                if (f.invoice_date === dia) continue;
                if (f.state === "draft") await execute("account.move", "write", [[f.id], { invoice_date: dia }]);
                else if (faturaLancadaSemPagamento(f)) await comFaturaReaberta(f.id, () => execute("account.move", "write", [[f.id], { invoice_date: dia }]));
                else avisos.push("A fatura " + f.name + " já está lançada e mantém a data " + (f.invoice_date || "") + ".");
            }
            return avisos;
        };

        // Mantém a(s) fatura(s) PROVISÓRIA(S) (rascunho) do pedido idênticas às linhas do pedido de venda:
        // atualiza quantidade/preço/desconto, cria as linhas novas e apaga as que saíram do pedido.
        // Faturas já lançadas (posted) nunca são mexidas aqui.
        // (antes só a QUANTIDADE das linhas existentes era copiada: desconto e preço alterados no pedido ficavam de fora da fatura)
        const sincronizarFaturaProvisoriaComPedido = async (orderId) => {
            const oid = Number(orderId);
            const ped = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids"] });
            const ids = (ped && ped[0] && ped[0].invoice_ids) || [];
            if (ids.length === 0) return;

            // rascunhos + lançadas sem pagamento (estas são reabertas e relançadas só se houver diferença)
            const candidatas = await execute("account.move", "search_read", [[["id", "in", ids], ["state", "in", ["draft", "posted"]], ["move_type", "=", "out_invoice"]]], { fields: CAMPOS_FATURA_ESTADO });
            const rascunhos = (candidatas || []).filter(f => f.state === "draft" || faturaLancadaSemPagamento(f));
            if (rascunhos.length === 0) return;

            // Nomes dos campos mudam entre versões do Odoo (tax_id/tax_ids, product_uom/product_uom_id)
            let defsSol = {};
            try { defsSol = await cached("fields_sync_sale.order.line", TTL_LONG, () => execute("sale.order.line", "fields_get", [], { attributes: ["type"] })) || {}; } catch (e) { defsSol = {}; }
            const campoImposto = defsSol.tax_ids ? "tax_ids" : (defsSol.tax_id ? "tax_id" : null);
            const campoUnidade = defsSol.product_uom_id ? "product_uom_id" : (defsSol.product_uom ? "product_uom" : null);
            const camposSol = ["id", "product_id", "name", "product_uom_qty", "price_unit", "discount"];
            if (campoImposto) camposSol.push(campoImposto);
            if (campoUnidade) camposSol.push(campoUnidade);
            const sols = await execute("sale.order.line", "search_read", [[["order_id", "=", oid], ["display_type", "=", false]]], { fields: camposSol });
            const solIds = new Set((sols || []).map(s => s.id));
            const diferente = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) > 0.000001;

            for (const f of rascunhos) {
                const linhas = await execute("account.move.line", "search_read", [[["move_id", "=", f.id], ["display_type", "=", "product"]]], {
                    fields: ["id", "sale_line_ids", "quantity", "price_unit", "discount"]
                });

                const cmds = [];
                const porSol = {};
                for (const l of (linhas || [])) {
                    const solId = (l.sale_line_ids || []).find(id => solIds.has(id));
                    if (solId && !porSol[solId]) porSol[solId] = l;
                    else cmds.push([2, l.id, 0]); // linha que saiu do pedido (ou duplicada)
                }

                for (const s of (sols || [])) {
                    const l = porSol[s.id];
                    if (l) {
                        const vals = {};
                        if (diferente(l.quantity, s.product_uom_qty)) vals.quantity = s.product_uom_qty;
                        if (diferente(l.price_unit, s.price_unit)) vals.price_unit = s.price_unit;
                        if (diferente(l.discount, s.discount)) vals.discount = Number(s.discount) || 0;
                        if (Object.keys(vals).length > 0) cmds.push([1, l.id, vals]);
                    } else {
                        const vals = await onlyExistingFields("account.move.line", {
                            product_id: Array.isArray(s.product_id) ? s.product_id[0] : s.product_id,
                            name: s.name,
                            quantity: s.product_uom_qty,
                            price_unit: s.price_unit,
                            discount: s.discount || 0,
                            product_uom_id: campoUnidade && Array.isArray(s[campoUnidade]) ? s[campoUnidade][0] : undefined,
                            tax_ids: [[6, 0, (campoImposto && s[campoImposto]) || []]],
                            sale_line_ids: [[6, 0, [s.id]]]
                        });
                        cmds.push([0, 0, vals]);
                    }
                }

                const aplicar = async () => {
                    if (cmds.length > 0) await execute("account.move", "write", [[f.id], { invoice_line_ids: cmds }]);
                    await applyForcedAccountToInvoice(f.id);
                };
                if (f.state === "draft") await aplicar();
                else if (cmds.length > 0) await comFaturaReaberta(f.id, aplicar);
            }
        };

        // Devolve ao estoque de origem os itens de todas as entregas JÁ CONCLUÍDAS de um pedido
        // (mesmo processo manual do Odoo: entrega > "Devolução" > criar devolução > "Validar" o recebimento).
        // Só devolve o que ainda não foi devolvido, então chamar de novo não duplica a devolução.
        const devolverEntregasDoPedido = async (orderId) => {
            const oid = Number(orderId);
            const devolvidos = [];
            const avisos = [];

            const pickings = await execute("stock.picking", "search_read", [[
                ["sale_id", "=", oid], ["state", "=", "done"], ["picking_type_code", "=", "outgoing"]
            ]], { fields: ["id", "name", "location_id", "location_dest_id", "picking_type_id", "partner_id"] });

            for (const p of (pickings || [])) {
                try {
                    // 1) o que saiu nesta entrega
                    let moves;
                    try {
                        moves = await execute("stock.move", "search_read", [[["picking_id", "=", p.id], ["state", "=", "done"]]], { fields: ["id", "quantity"] });
                    } catch (e) {
                        moves = await execute("stock.move", "search_read", [[["picking_id", "=", p.id], ["state", "=", "done"]]], { fields: ["id", "quantity_done"] });
                        moves = moves.map(m => ({ id: m.id, quantity: m.quantity_done }));
                    }
                    const moveIds = (moves || []).map(m => m.id);
                    if (moveIds.length === 0) continue;

                    // 2) o que já foi devolvido antes (evita devolver duas vezes)
                    const jaDevolvidos = await execute("stock.move", "search_read", [[["origin_returned_move_id", "in", moveIds], ["state", "!=", "cancel"]]], {
                        fields: ["origin_returned_move_id", "product_uom_qty", "quantity", "state"]
                    }).catch(() => []);
                    const devolvidoPorMove = {};
                    (jaDevolvidos || []).forEach(r => {
                        const origem = Array.isArray(r.origin_returned_move_id) ? r.origin_returned_move_id[0] : r.origin_returned_move_id;
                        const qtd = r.state === "done" ? (r.quantity || 0) : (r.product_uom_qty || 0);
                        devolvidoPorMove[origem] = (devolvidoPorMove[origem] || 0) + qtd;
                    });

                    const restante = {};
                    let temAlgoParaDevolver = false;
                    moves.forEach(m => {
                        restante[m.id] = Math.max(0, (m.quantity || 0) - (devolvidoPorMove[m.id] || 0));
                        if (restante[m.id] > 0) temAlgoParaDevolver = true;
                    });
                    if (!temAlgoParaDevolver) continue;

                    // 3) cria o recebimento de devolução (o que o botão "Devolução" faz no Odoo).
                    // Nesta versão do Odoo o assistente "stock.return.picking" não existe mais:
                    // o botão cria direto um recebimento em rascunho, e é isso que fazemos aqui,
                    // já com a "Demanda" igual à quantidade que saiu no pedido.
                    const origemId = Array.isArray(p.location_id) ? p.location_id[0] : p.location_id;      // estoque de onde saiu
                    const clienteLocId = Array.isArray(p.location_dest_id) ? p.location_dest_id[0] : p.location_dest_id;
                    const tipoOrigemId = Array.isArray(p.picking_type_id) ? p.picking_type_id[0] : p.picking_type_id;

                    // tipo de operação de devolução ("Recebimentos") definido no tipo da entrega
                    let tipoDevolucaoId = null;
                    let armazemTipoId = null;
                    try {
                        const defsTipo = await onlyExistingFields("stock.picking.type", { return_picking_type_id: 1, warehouse_id: 1 });
                        const camposTipo = Object.keys(defsTipo);
                        if (camposTipo.length > 0) {
                            const tp = await execute("stock.picking.type", "read", [[tipoOrigemId]], { fields: camposTipo });
                            if (tp && tp[0] && Array.isArray(tp[0].return_picking_type_id)) tipoDevolucaoId = tp[0].return_picking_type_id[0];
                            if (tp && tp[0] && Array.isArray(tp[0].warehouse_id)) armazemTipoId = tp[0].warehouse_id[0];
                        }
                    } catch (e) { /* tenta o plano B abaixo */ }
                    if (!tipoDevolucaoId) {
                        // plano B: tipo "Recebimentos" do mesmo armazém da entrega
                        const dom = [["code", "=", "incoming"]];
                        if (armazemTipoId) dom.push(["warehouse_id", "=", armazemTipoId]);
                        const incoming = await execute("stock.picking.type", "search_read", [dom], { fields: ["id"], limit: 1 }).catch(() => []);
                        if (incoming && incoming[0]) tipoDevolucaoId = incoming[0].id;
                    }
                    if (!tipoDevolucaoId) throw new Error("não foi encontrado o tipo de operação de devolução (Recebimentos) deste local");

                    // linhas originais completas (para copiar produto e unidade de medida)
                    const movesCompletos = await execute("stock.move", "read", [moveIds]);
                    const moveCommands = [];
                    for (const mv of movesCompletos) {
                        const qtd = restante[mv.id] || 0;
                        if (qtd <= 0) continue;
                        const uom = Array.isArray(mv.product_uom) ? mv.product_uom[0] : (Array.isArray(mv.uom_id) ? mv.uom_id[0] : null);
                        const vals = await onlyExistingFields("stock.move", {
                            product_id: Array.isArray(mv.product_id) ? mv.product_id[0] : mv.product_id,
                            product_uom_qty: qtd,
                            product_uom: uom,
                            uom_id: uom,
                            location_id: clienteLocId,
                            location_dest_id: origemId,
                            origin_returned_move_id: mv.id,
                            picking_type_id: tipoDevolucaoId,
                            origin: "Devolução de " + p.name
                        });
                        moveCommands.push([0, 0, vals]);
                    }

                    const pickingVals = await onlyExistingFields("stock.picking", {
                        picking_type_id: tipoDevolucaoId,
                        partner_id: Array.isArray(p.partner_id) ? p.partner_id[0] : false,
                        origin: "Devolução de " + p.name,
                        location_id: clienteLocId,
                        location_dest_id: origemId,
                        return_id: p.id,
                        move_ids: moveCommands
                    });
                    const novoId = await execute("stock.picking", "create", [pickingVals]);
                    if (!novoId) throw new Error("o Odoo não criou o recebimento de devolução");

                    // 4) validar o recebimento (botão "Validar" do Odoo), com a quantidade devolvida
                    let info = await execute("stock.picking", "read", [[novoId]], { fields: ["name", "state"] });
                    if (info[0].state === "draft") {
                        await execute("stock.picking", "action_confirm", [[novoId]]);
                    }
                    const novosMoves = await execute("stock.move", "search_read", [[["picking_id", "=", novoId]]], { fields: ["id", "product_uom_qty"] });
                    for (const mv of (novosMoves || [])) {
                        try {
                            await execute("stock.move", "write", [[mv.id], { quantity: mv.product_uom_qty }]);
                        } catch (e2) {
                            await execute("stock.move", "write", [[mv.id], { quantity_done: mv.product_uom_qty }]).catch(() => {});
                        }
                    }

                    const vr = await execute("stock.picking", "button_validate", [[novoId]], { context: { skip_sms: true } });
                    // se o Odoo abrir uma janela de confirmação (ex.: criar pendência), responde por ela
                    if (vr && typeof vr === "object" && vr.res_model) {
                        const wctx = Object.assign({}, vr.context || {}, { skip_sms: true });
                        const wid2 = await execute(vr.res_model, "create", [{}], { context: wctx });
                        const metodo = vr.res_model === "stock.backorder.confirmation" ? "process_cancel_backorder" : "process";
                        await execute(vr.res_model, metodo, [[wid2]], { context: wctx });
                    }

                    info = await execute("stock.picking", "read", [[novoId]], { fields: ["name", "state"] });
                    if (info[0].state === "done") {
                        devolvidos.push(info[0].name);
                    } else {
                        avisos.push("A devolução " + info[0].name + " foi criada, mas não foi validada. Valide-a no Odoo para o item voltar ao estoque.");
                    }
                } catch (e) {
                    avisos.push("Não foi possível devolver ao estoque a entrega " + p.name + ": " + e.message + " Faça a devolução manualmente no Odoo.");
                }
            }
            return { devolvidos, avisos };
        };

        // Quando a geração da fatura não gera nenhuma fatura (sem lançar erro), busca o motivo
        // olhando quanto já foi pedido/entregue/faturado em cada linha, para explicar na mensagem
        const diagnosticarPedidoSemFatura = async (orderId) => {
            try {
                const orders = await execute("sale.order", "search_read", [[["id", "=", Number(orderId)]]], { fields: ["invoice_status"] });
                const statusLabels = { no: "nada a faturar", to_invoice: "a faturar", invoiced: "já totalmente faturado", upselling: "faturamento adicional disponível" };
                const orderStatus = orders && orders[0] ? (statusLabels[orders[0].invoice_status] || orders[0].invoice_status) : "desconhecido";

                const lines = await execute("sale.order.line", "search_read", [[["order_id", "=", Number(orderId)], ["display_type", "=", false]]], {
                    fields: ["product_id", "product_uom_qty", "qty_delivered", "qty_invoiced"]
                });
                const linesTxt = (lines || []).map(l => {
                    const name = Array.isArray(l.product_id) ? l.product_id[1] : String(l.product_id);
                    return `${name} (pedido: ${l.product_uom_qty}, entregue: ${l.qty_delivered}, já faturado: ${l.qty_invoiced})`;
                }).join("; ");

                return ` Status de faturamento do pedido: ${orderStatus}. ${linesTxt}`;
            } catch (e) {
                return "";
            }
        };

        // AÇÃO: BUSCAR PAGAMENTOS DA FATURA
        if (action === "get_invoice_payments") {
            const { order_id } = body;
            if (!order_id) return res.status(400).json({ error: "ID da fatura é obrigatório." });

            const invoice = await execute("account.move", "read", [[Number(order_id)]], {
                fields: ["invoice_payments_widget"]
            });

            let paymentIds = [];
            if (invoice && invoice[0] && invoice[0].invoice_payments_widget) {
                const widgetData = typeof invoice[0].invoice_payments_widget === 'string' 
                    ? JSON.parse(invoice[0].invoice_payments_widget) 
                    : invoice[0].invoice_payments_widget;

                if (widgetData && widgetData.content) {
                    paymentIds = widgetData.content.map(p => p.account_payment_id).filter(Boolean);
                }
            }

            if (paymentIds.length === 0) {
                const paymentsFound = await execute("account.payment", "search_read", [[["ref", "ilike", order_id]]], {
                    fields: ["id", "name", "amount", "date", "state", "journal_id", "partner_id"]
                });
                return res.status(200).json({ payments: paymentsFound || [] });
            }

            const payments = await execute("account.payment", "search_read", [[["id", "in", paymentIds]]], {
                fields: ["id", "name", "amount", "date", "state", "journal_id", "partner_id"]
            });

            return res.status(200).json({ payments: payments || [] });
        }

        // AÇÃO: MUDAR PAGAMENTO PARA PROVISÓRIO (VOLTAR PARA PROVISÓRIO)
        if (action === "unpost_payment") {
            const { payment_id } = body;
            if (!payment_id) return res.status(400).json({ error: "ID do pagamento é obrigatório." });

            const faturasAntes = await faturasDoPagamento(payment_id);
            await execute("account.payment", "action_draft", [[Number(payment_id)]]);
            await sincronizarPorPagamento(faturasAntes);
            return res.status(200).json({ success: true });
        }

        // AÇÃO: LANÇAR / CONFIRMAR PAGAMENTO NO ODOO
        if (action === "post_payment") {
            const { payment_id } = body;
            if (!payment_id) return res.status(400).json({ error: "ID do pagamento é obrigatório." });

            await execute("account.payment", "action_post", [[Number(payment_id)]]);
            await sincronizarPorPagamento(await faturasDoPagamento(payment_id));
            return res.status(200).json({ success: true });
        }

        // AÇÃO: ATUALIZAR PAGAMENTO
        if (action === "update_payment") {
            const { payment_id, journal_id, amount, date } = body;
            if (!payment_id) return res.status(400).json({ error: "ID do pagamento é obrigatório." });

            const writeData = {};
            if (journal_id) writeData.journal_id = Number(journal_id);
            if (amount !== undefined) {
                if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) return res.status(400).json({ error: "Informe um valor de pagamento maior que zero." });
                writeData.amount = Number(amount);
            }
            if (date) writeData.date = date;

            await execute("account.payment", "write", [[Number(payment_id)], writeData]);
            return res.status(200).json({ success: true });
        }

        // AÇÃO: EXCLUIR PAGAMENTO (APENAS SE ESTIVER EM PROVISÓRIO)
        if (action === "delete_payment") {
            const { payment_id } = body;
            if (!payment_id) return res.status(400).json({ error: "ID do pagamento é obrigatório." });

            await execute("account.payment", "unlink", [[Number(payment_id)]]);
            return res.status(200).json({ success: true });
        }

        // AÇÃO: BUSCAR DIÁRIOS / CONTAS DE PAGAMENTO (BANCO/CAIXA)
        if (action === "get_payment_journals") {
            const accounts = await getPaymentAccounts();
            return res.status(200).json({ result: accounts });
        }

        // ---- Crédito do cliente: pagamentos/créditos em aberto, sem fatura ligada ----
        const r2c = n => Math.round(Number(n) * 100) / 100;
        const LINHA_RECEBER_C = ["account_id.account_type", "=", "asset_receivable"];
        const linhasDeCreditoC = async (partnerId, exceptMoveId) => {
            const dom = [["partner_id", "child_of", Number(partnerId)], LINHA_RECEBER_C, ["parent_state", "=", "posted"], ["amount_residual", "<", 0]];
            if (exceptMoveId) dom.push(["move_id", "!=", Number(exceptMoveId)]);
            return (await execute("account.move.line", "search_read", [dom], { fields: ["id", "amount_residual", "date"], order: "date asc, id asc" })) || [];
        };
        const saldoCredito = async (partnerId, exceptMoveId) => {
            const linhas = await linhasDeCreditoC(partnerId, exceptMoveId);
            return Math.max(0, r2c(linhas.reduce((t, l) => t - Number(l.amount_residual), 0)));
        };

        // Cliente (cadastro comercial) e saldo da fatura
        const clienteDaFatura = async (invoiceId) => {
            const f = await execute("account.move", "read", [[Number(invoiceId)]], { fields: ["partner_id", "commercial_partner_id", "name", "state", "amount_residual"] });
            const inv = f && f[0];
            if (!inv) return null;
            const pid = Array.isArray(inv.commercial_partner_id) ? inv.commercial_partner_id[0]
                : (Array.isArray(inv.partner_id) ? inv.partner_id[0] : null);
            return { inv, partnerId: pid, payerId: Array.isArray(inv.partner_id) ? inv.partner_id[0] : pid };
        };

        // Fatura provisória só é lançada no pagamento: sincroniza com o pedido e lança. Devolve true se lançou agora.
        const lancarFaturaSeProvisoria = async (invoiceId, invoiceDate) => {
            const fat = await execute("account.move", "read", [[invoiceId]], { fields: ["state"] });
            if (!fat || fat.length === 0) { const err = new Error("Fatura não encontrada."); err.status = 404; throw err; }
            if (fat[0].state === "cancel") { const err = new Error("Esta fatura está cancelada."); err.status = 400; throw err; }
            if (fat[0].state !== "draft") return false; // já lançada (agora a fatura é lançada na confirmação)
            const peds = await execute("sale.order", "search_read", [[["invoice_ids", "in", [invoiceId]]]], { fields: ["id"] });
            for (const p of (peds || [])) await sincronizarFaturaProvisoriaComPedido(p.id);
            // a data da fatura é sempre a do pedido; a data recebida só vale se não houver pedido ligado
            let datou = false;
            for (const p of (peds || [])) { await sincronizarDataDaFatura(p.id).catch(() => {}); datou = true; }
            if (invoiceDate && !datou) await execute("account.move", "write", [[invoiceId], { invoice_date: invoiceDate }]);
            await definirDiarioVendasSemNF(invoiceId);
            await execute("account.move", "action_post", [[invoiceId]]);
            return true;
        };

        // Odoo novo: a conta bancária da EMPRESA ligada à fatura precisa estar marcada como "confiável" para registrar
        // pagamento ("Confiar na Conta Bancária"). É a conta da própria empresa, então o Integrador marca sozinho.
        const confiarContaBancariaDaFatura = async (invoiceId) => {
            try {
                const f = await execute("account.move", "read", [[Number(invoiceId)]], { fields: ["partner_bank_id"] });
                const bankId = f && f[0] && Array.isArray(f[0].partner_bank_id) ? f[0].partner_bank_id[0] : null;
                if (!bankId) return false;
                const defs = await cached("fields_res.partner.bank", TTL_LONG, () => execute("res.partner.bank", "fields_get", [], { attributes: ["type"] })) || {};
                const campo = ["allow_out_payment", "is_trusted", "trusted"].find(c => defs[c] && defs[c].type === "boolean");
                if (!campo) return false;
                const b = await execute("res.partner.bank", "read", [[bankId]], { fields: [campo] });
                if (b && b[0] && b[0][campo]) return false;
                await execute("res.partner.bank", "write", [[bankId], { [campo]: true }]);
                return true;
            } catch (e) { console.warn("conta bancária não marcada como confiável:", e.message); return false; }
        };

        // Escreve a observação no campo "Referência" do lançamento no diário e no campo "Anotação" do pagamento
        // (os nomes técnicos mudam entre versões do Odoo, então procura pelo rótulo e tenta cada campo com segurança)
        const anotarPagamento = async (paymentId, texto) => {
            try {
                const pgInfo = await execute("account.payment", "read", [[paymentId]], { fields: ["move_id"] });
                const mvId = pgInfo && pgInfo[0] && Array.isArray(pgInfo[0].move_id) ? pgInfo[0].move_id[0] : null;
                if (mvId) { try { await execute("account.move", "write", [[mvId], { ref: texto }]); } catch (e) { /* melhor esforço */ } }
                const defs = await cached("fields_text_account.payment", TTL_LONG, () => execute("account.payment", "fields_get", [], { attributes: ["string", "type", "readonly"] }));
                const candidatos = Object.keys(defs || {}).filter(k => {
                    const d = defs[k];
                    if (!d || !["char", "text"].includes(d.type)) return false;
                    return k === "memo" || k === "ref" || /^(anota[cç][aã]o|memo)$/i.test(String(d.string || "").trim());
                });
                for (const campo of candidatos) {
                    try { await execute("account.payment", "write", [[paymentId], { [campo]: texto }]); } catch (e) { /* campo calculado/somente leitura */ }
                }
            } catch (e) { /* a observação é complementar: não impede o lançamento */ }
        };

        // AÇÃO: CRÉDITO DISPONÍVEL DO CLIENTE (pela fatura ou direto pelo cliente)
        if (action === "get_customer_credit") {
            const { invoice_id, partner_id } = body;
            if (invoice_id) {
                const c = await clienteDaFatura(invoice_id);
                if (!c || !c.partnerId) return res.status(200).json({ credit: 0 });
                return res.status(200).json({ credit: await saldoCredito(c.partnerId, invoice_id), partner_id: c.partnerId });
            }
            if (!partner_id) return res.status(200).json({ credit: 0 });
            return res.status(200).json({ credit: await saldoCredito(partner_id) });
        }

        // AÇÃO: USAR CRÉDITO DO CLIENTE NA FATURA (valor escolhido pelo usuário)
        if (action === "apply_customer_credit") {
            const { invoice_id, amount, invoice_date } = body;
            const X = r2c(amount);
            if (!invoice_id || !(X > 0)) return res.status(400).json({ error: "Informe o valor do crédito a usar." });
            const invoiceId = Number(invoice_id);

            let lancadaAgora = false;
            try {
                lancadaAgora = await lancarFaturaSeProvisoria(invoiceId, invoice_date);
            } catch (e) {
                return res.status(e.status || 400).json({ error: e.status ? e.message : "Não foi possível lançar a fatura para usar o crédito: " + e.message });
            }
            const desfazerLancamento = async () => { if (lancadaAgora) { try { await execute("account.move", "button_draft", [[invoiceId]]); } catch (e2) { /* melhor esforço */ } } };

            const c = await clienteDaFatura(invoiceId);
            if (!c || c.inv.state !== "posted") { await desfazerLancamento(); return res.status(400).json({ error: "A fatura não está lançada." }); }

            const residual = r2c(c.inv.amount_residual);
            if (X > residual + 0.005) { await desfazerLancamento(); return res.status(400).json({ error: "O crédito informado é maior que o saldo da fatura (" + residual.toFixed(2).replace(".", ",") + ")." }); }

            const creditos = await linhasDeCreditoC(c.partnerId, invoiceId);
            const disponivel = r2c(creditos.reduce((t, l) => t - Number(l.amount_residual), 0));
            if (X > disponivel + 0.005) { await desfazerLancamento(); return res.status(400).json({ error: "O cliente só tem " + disponivel.toFixed(2).replace(".", ",") + " de crédito." }); }

            const linhaFat = await execute("account.move.line", "search_read", [[["move_id", "=", invoiceId], LINHA_RECEBER_C, ["amount_residual", ">", 0]]], { fields: ["id", "amount_residual"], limit: 1 });
            if (!linhaFat || linhaFat.length === 0) { await desfazerLancamento(); return res.status(400).json({ error: "A fatura não tem saldo a receber." }); }
            const fatId = linhaFat[0].id;

            let faltaUsar = X, saldoFat = residual, aplicado = 0;
            try {
                for (const cl of creditos) {
                    if (faltaUsar <= 0.004 || saldoFat <= 0.004) break;
                    const credLinha = r2c(-cl.amount_residual);
                    const natural = r2c(Math.min(credLinha, saldoFat));      // o que a conciliação normal do Odoo usaria
                    const a = r2c(Math.min(faltaUsar, natural));
                    if (a <= 0.004) continue;
                    if (Math.abs(a - natural) < 0.005) {
                        // usa a linha inteira (ou até quitar a fatura): conciliação padrão do Odoo
                        await execute("account.move.line", "reconcile", [[fatId, cl.id]]);
                    } else {
                        // usa só uma parte do crédito: conciliação parcial com o valor escolhido
                        await execute("account.partial.reconcile", "create", [{
                            debit_move_id: fatId, credit_move_id: cl.id,
                            amount: a, debit_amount_currency: a, credit_amount_currency: a
                        }]);
                    }
                    aplicado = r2c(aplicado + a); faltaUsar = r2c(faltaUsar - a); saldoFat = r2c(saldoFat - a);
                }
            } catch (e) {
                if (aplicado <= 0) await desfazerLancamento();
                return res.status(500).json({ error: "Não foi possível usar o crédito: " + e.message, applied: aplicado });
            }
            if (faltaUsar > 0.005) return res.status(500).json({ error: "Só foi possível usar " + aplicado.toFixed(2).replace(".", ",") + " de crédito.", applied: aplicado });

            try { await sincronizarBloqueioEntregas(invoiceId); } catch (e) { /* melhor esforço */ }
            return res.status(200).json({ success: true, applied: aplicado, residual: saldoFat });
        }

        // AÇÃO: REGISTRAR PAGAMENTO DA FATURA
        // Se a fatura ainda estiver PROVISÓRIA (rascunho), ela só é lançada aqui, junto com o pagamento.
        // Se qualquer etapa falhar depois de lançar, a fatura volta para Provisória.
        // O que passar do saldo da fatura vira crédito do cliente (pagamento sem fatura ligada).
        if (action === "register_payment") {
            const { order_id, journal_id, amount, payment_date, invoice_date } = body;
            if (!order_id || !journal_id || !amount) {
                return res.status(400).json({ error: "Campos obrigatórios não informados." });
            }
            // valor inválido (texto, negativo, zero) não pode seguir: antes dava "sucesso" sem registrar nada
            if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) {
                return res.status(400).json({ error: "Informe um valor de pagamento maior que zero." });
            }

            // Só aceita contas do tipo "Banco e caixa"
            const allowedAccounts = await getPaymentAccounts();
            if (!allowedAccounts.some(a => a.has_journal && a.id === Number(journal_id))) {
                return res.status(400).json({ error: "Conta inválida: só são permitidas contas do tipo Banco e caixa." });
            }

            const invoiceId = Number(order_id);

            // Mesmo envio repetido (clique duplo, reenvio da tela): não lança o pagamento de novo
            const rid = typeof body.request_id === "string" ? body.request_id.trim().slice(0, 80) : "";
            const chavePag = rid ? "pag:" + invoiceId + ":" + rid : "";
            if (chavePag) {
                const anterior = _pagamentosRecentes.get(chavePag);
                if (anterior && anterior.exp > Date.now()) {
                    if (anterior.estado === "ok") return res.status(200).json({ ...anterior.resposta, repetido: true });
                    return res.status(409).json({ error: "Este pagamento já está sendo processado. Aguarde alguns segundos e confira a venda." });
                }
                limparPagamentosRecentes();
                _pagamentosRecentes.set(chavePag, { estado: "processando", exp: Date.now() + 120000 });
            }
            const liberarPagamento = () => { if (chavePag) _pagamentosRecentes.delete(chavePag); };

            let lancadaAgora = false;
            let excedente = 0;
            let pagoNaFatura = 0;
            // "cap_to_balance": o valor nunca passa do saldo real da fatura (sem crédito do cliente). Usado no pagamento em lote,
            // onde os valores vêm da lista da tela e podem estar desatualizados (venda alterada ou paga por outra pessoa).
            const limitarAoSaldo = body.cap_to_balance === true;
            try {
                try {
                    lancadaAgora = await lancarFaturaSeProvisoria(invoiceId, invoice_date);
                } catch (e) {
                    liberarPagamento();
                    if (e.status) return res.status(e.status).json({ error: e.message });
                    throw e;
                }

                const c = await clienteDaFatura(invoiceId);
                const valor = r2c(amount);
                const residual = c ? Math.max(0, r2c(c.inv.amount_residual)) : valor;
                const paraFatura = Math.min(valor, residual);
                if (limitarAoSaldo && paraFatura <= 0.004) throw new Error("esta fatura já está paga.");
                excedente = limitarAoSaldo ? 0 : r2c(valor - paraFatura);
                pagoNaFatura = paraFatura;

                if (paraFatura > 0.004) {
                    const ctx = { active_model: "account.move", active_ids: [invoiceId] };
                    const gerarPagamento = async () => {
                        const wizardId = await execute("account.payment.register", "create", [{
                            journal_id: Number(journal_id),
                            amount: paraFatura,
                            payment_date: payment_date || false
                        }], { context: ctx });
                        if (!wizardId) throw new Error("Não foi possível gerar o pagamento no Odoo.");
                        await execute("account.payment.register", "action_create_payments", [[wizardId]], { context: ctx });
                    };
                    await confiarContaBancariaDaFatura(invoiceId);
                    try { await gerarPagamento(); }
                    catch (e) {
                        // se mesmo assim o Odoo reclamar da conta bancária, marca como confiável e tenta mais uma vez
                        if (/confi[áa]vel|trusted/i.test(String(e.message)) && await confiarContaBancariaDaFatura(invoiceId)) await gerarPagamento();
                        else throw e;
                    }
                }

                // Passou do saldo: o excedente entra como pagamento do cliente sem fatura (= crédito para compras futuras)
                if (excedente > 0.004) {
                    if (!c || !c.payerId) throw new Error("não foi possível identificar o cliente para guardar o crédito.");
                    const nomeCli = Array.isArray(c.inv.partner_id) ? c.inv.partner_id[1] : "";
                    const obs = "Crédito adicionado para " + nomeCli;
                    const dados = await onlyExistingFields("account.payment", {
                        payment_type: "inbound", partner_type: "customer", partner_id: c.payerId,
                        amount: excedente, journal_id: Number(journal_id),
                        memo: obs, ref: obs,
                        date: payment_date || undefined
                    });
                    const pid = await execute("account.payment", "create", [dados]);
                    await execute("account.payment", "action_post", [[pid]]);
                    await anotarPagamento(pid, obs);
                }
            } catch (e) {
                liberarPagamento();
                if (lancadaAgora) {
                    try { await execute("account.move", "button_draft", [[invoiceId]]); } catch (e2) { /* melhor esforço */ }
                }
                return res.status(500).json({ error: "Não foi possível registrar o pagamento: " + e.message + (lancadaAgora ? " A fatura continua Provisória." : "") });
            }

            // Fatura paga => tranca a entrega do pedido
            try { await sincronizarBloqueioEntregas(invoiceId); } catch (e) { /* melhor esforço */ }
            const respostaPag = { success: true, excess: excedente, paid: pagoNaFatura };
            if (chavePag) _pagamentosRecentes.set(chavePag, { estado: "ok", resposta: respostaPag, exp: Date.now() + 120000 });
            return res.status(200).json(respostaPag);
        }

        // AÇÃO: CONTAS A RECEBER / A PAGAR (soma do "valor devido" das faturas e contas não canceladas e não pagas)
        if (action === "get_receivable_payable") {
            const hoje = (typeof body.today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.today)) ? body.today : hojeManaus();

            // Versão rápida: o Odoo soma por tipo de documento e devolve só alguns números (antes baixava até 5.000 faturas)
            const somarRapido = async (tipos, tiposNegativos) => {
                const base = [["move_type", "in", tipos], ["state", "!=", "cancel"], ["payment_state", "!=", "paid"]];
                const sinal = t => tiposNegativos.includes(t) ? -1 : 1;
                const somaPorTipo = async (extra) => {
                    const grupos = await execute("account.move", "read_group", [[...base, ...extra], ["amount_residual:sum"], ["move_type"]], { lazy: false });
                    return (grupos || []).reduce((a, g) => a + sinal(g.move_type) * (Number(g.amount_residual) || 0), 0);
                };
                const tiposPositivos = tipos.filter(t => !tiposNegativos.includes(t));
                const [total, vencido, qtdGrupos] = await Promise.all([
                    somaPorTipo([]),
                    somaPorTipo([["invoice_date_due", "<", hoje]]),
                    // documentos que contam como "em aberto": os de valor positivo (créditos/devoluções não entram na contagem)
                    execute("account.move", "read_group", [[...base, ["move_type", "in", tiposPositivos], ["amount_residual", ">", 0]], ["amount_residual:sum"], ["move_type"]], { lazy: false })
                ]);
                const qtd = (qtdGrupos || []).reduce((a, g) => a + (Number(g.__count) || 0), 0);
                return { total: arred2(total), vencido: arred2(vencido), qtd };
            };

            // Versão antiga (reserva): baixa as faturas e soma aqui
            const somarLegado = async (tipos, tiposNegativos) => {
                const docs = await execute("account.move", "search_read", [[
                    ["move_type", "in", tipos],
                    ["state", "!=", "cancel"],
                    ["payment_state", "!=", "paid"]
                ]], { fields: ["move_type", "amount_residual", "invoice_date_due"], limit: 5000 });

                let total = 0, vencido = 0, qtd = 0;
                for (const d of (docs || [])) {
                    const valor = (Number(d.amount_residual) || 0) * (tiposNegativos.includes(d.move_type) ? -1 : 1);
                    total += valor;
                    if (valor > 0) qtd++;
                    if (d.invoice_date_due && d.invoice_date_due < hoje) vencido += valor;
                }
                return { total: Math.round(total * 100) / 100, vencido: Math.round(vencido * 100) / 100, qtd };
            };

            const somar = (tipos, neg) => somarRapido(tipos, neg).catch(e => {
                console.warn("read_group de contas a receber/pagar indisponível, usando a busca antiga:", e.message);
                return somarLegado(tipos, neg);
            });
            // A RECEBER = igual ao Balanço Patrimonial do Odoo: saldo da conta 1.01.02.02.01 (Duplicatas a Receber),
            // só lançamentos publicados. Já desconta créditos/pagamentos soltos de clientes e ignora faturas provisórias.
            const receberDoBalanco = async () => {
                const base = [["account_id.code", "=", CONTA_RECEBER_CLIENTE_NOVO], ["parent_state", "=", "posted"], ["date", "<=", hoje]];
                const [gTotal, gVencido, gAberto] = await Promise.all([
                    execute("account.move.line", "read_group", [base, ["balance:sum"], []], { lazy: false }),
                    execute("account.move.line", "read_group", [[...base, ["reconciled", "=", false], ["amount_residual", ">", 0], ["date_maturity", "<", hoje]], ["amount_residual:sum"], []], { lazy: false }),
                    execute("account.move.line", "read_group", [[...base, ["reconciled", "=", false], ["amount_residual", ">", 0], ["move_id.move_type", "in", ["out_invoice", "out_receipt"]]], ["amount_residual:sum"], []], { lazy: false })
                ]);
                const soma = (g, campo) => (g || []).reduce((a, x) => a + (Number(x[campo]) || 0), 0);
                const qtd = (gAberto || []).reduce((a, x) => a + (Number(x.__count) || 0), 0);
                return { total: arred2(soma(gTotal, "balance")), vencido: arred2(soma(gVencido, "amount_residual")), qtd };
            };
            const receberOuAntigo = () => receberDoBalanco().catch(e => {
                console.warn("saldo da conta a receber indisponível, usando as faturas:", e.message);
                return somar(["out_invoice", "out_refund", "out_receipt"], ["out_refund"]);
            });
            const [receber, pagar] = await Promise.all([
                receberOuAntigo(),
                somar(["in_invoice", "in_refund", "in_receipt"], ["in_refund"])
            ]);
            return res.status(200).json({ receber, pagar });
        }

        // AÇÃO: BUSCAR CONTAS FINANCEIRAS E SALDO
        if (action === "get_financial_accounts") {
            const query = body.query || "";
            const domain = [["account_type", "in", ["asset_cash", "bank_and_cash"]]];
            
            if (query) {
                domain.push('|', ['name', 'ilike', query], ['code', 'ilike', query]);
            }

            let accounts = await execute("account.account", "search_read", [domain], {
                fields: ["id", "code", "name", "account_type", "current_balance"],
                limit: 100,
                order: "code asc"
            });

            // Uma única consulta agrupada traz o saldo de todas as contas de uma vez
            const balanceById = {};
            const accountIds = (accounts || []).map(a => a.id);
            if (accountIds.length > 0) {
                try {
                    const groups = await execute("account.move.line", "read_group", [
                        [["account_id", "in", accountIds], ["parent_state", "=", "posted"]]
                    ], {
                        groupby: ["account_id"],
                        fields: ["balance"]
                    });
                    (groups || []).forEach(g => {
                        if (Array.isArray(g.account_id)) balanceById[g.account_id[0]] = g.balance;
                    });
                } catch (e) {}
            }

            // Todas as contas do tipo "Banco e caixa", mesmo com saldo zerado
            const formattedAccounts = (accounts || [])
                .map(acc => ({
                    id: acc.id,
                    code: acc.code || "-",
                    name: acc.name || "-",
                    type: acc.account_type || "-",
                    balance: balanceById[acc.id] ?? acc.current_balance ?? 0
                }));

            return res.status(200).json({ result: formattedAccounts });
        }

        // AÇÃO: EXTRATO = ITENS DE DIÁRIO (account.move.line) LANÇADOS, SOMENTE DAS CONTAS "BANCO E CAIXA"
        // Mesma base do saldo atual das contas (itens lançados), então o extrato fecha com o saldo.
        // Filtros opcionais: date_from / date_to (AAAA-MM-DD), partner (texto), account_id
        if (action === "get_account_statement") {
            const accounts = await getCashBankAccounts();
            const accountIds = accounts.map(a => a.id);
            const accountsOut = accounts.map(a => ({ id: a.id, code: a.code, name: a.name }));
            if (accountIds.length === 0) return res.status(200).json({ result: [], accounts: [], limit: 1000 });

            // nome da conta SEM o código (ex.: "ITAÚ - ISAQUE")
            const nameById = {};
            accounts.forEach(a => { nameById[a.id] = a.name; });

            const LIMIT = 1000;
            const chosen = Number(body.account_id);
            const scopeIds = chosen && accountIds.includes(chosen) ? [chosen] : accountIds;

            const domain = [
                ["account_id", "in", scopeIds],
                ["parent_state", "=", "posted"]   // somente itens "Lançado"
            ];
            if (body.date_from) domain.push(["date", ">=", body.date_from]);
            if (body.date_to) domain.push(["date", "<=", body.date_to]);
            if (body.partner) domain.push(["partner_id.name", "ilike", String(body.partner)]);

            const lines = await execute("account.move.line", "search_read", [domain], {
                fields: ["id", "date", "partner_id", "account_id", "ref", "debit", "credit", "move_id"],
                order: "date desc, id desc",
                limit: LIMIT
            });

            // TIPO DA TRANSAÇÃO: descoberto pelo lançamento (account.move) e pelo pagamento (account.payment) de cada item
            const moveIds = [...new Set((lines || []).map(l => Array.isArray(l.move_id) ? l.move_id[0] : null).filter(Boolean))];
            const movesInfo = {}, paysInfo = {};
            if (moveIds.length) {
                const mv = await execute("account.move", "search_read", [[["id", "in", moveIds]]], { fields: ["id", "move_type", "ref"] }).catch(() => []);
                (mv || []).forEach(m => { movesInfo[m.id] = m; });
                let pays = await execute("account.payment", "search_read", [[["move_id", "in", moveIds]]], { fields: ["move_id", "payment_type", "partner_type", "is_internal_transfer"] }).catch(() => null);
                if (pays === null) pays = await execute("account.payment", "search_read", [[["move_id", "in", moveIds]]], { fields: ["move_id", "payment_type", "partner_type"] }).catch(() => []);
                (pays || []).forEach(pg => { const id = Array.isArray(pg.move_id) ? pg.move_id[0] : pg.move_id; paysInfo[id] = pg; });
            }
            const tipoDe = (l) => {
                const mid = Array.isArray(l.move_id) ? l.move_id[0] : null;
                const mv = movesInfo[mid] || {}, pg = paysInfo[mid];
                const ref = String(mv.ref || l.ref || "").toUpperCase();
                const entrada = (l.debit || 0) > (l.credit || 0);
                if (pg) {
                    if (pg.is_internal_transfer) return ["transferencia", "Transferência"];
                    if (pg.partner_type === "customer") return pg.payment_type === "inbound" ? ["receita_venda", "Receita de venda"] : ["estorno", "Devolução/estorno ao cliente"];
                    if (pg.partner_type === "supplier") return pg.payment_type === "outbound" ? ["despesa", "Despesa"] : ["estorno", "Reembolso de fornecedor"];
                    return entrada ? ["outras_entradas", "Outras entradas"] : ["outras_saidas", "Outras saídas"];
                }
                if (ref.startsWith("TRANSFERENCIA") || ref.startsWith("TRANSFERÊNCIA")) return ["transferencia", "Transferência"];
                if (ref.startsWith("AJUSTE DE SALDO")) return ["ajuste", "Ajuste de saldo"];
                if (mv.move_type === "out_invoice") return ["receita_venda", "Receita de venda"];
                if (mv.move_type === "in_invoice" || mv.move_type === "in_receipt") return ["despesa", "Despesa"];
                if (mv.move_type === "out_refund" || mv.move_type === "in_refund") return ["estorno", "Estorno"];
                return entrada ? ["outras_entradas", "Outras entradas"] : ["outras_saidas", "Outras saídas"];
            };

            const result = (lines || []).map(l => {
                const accId = Array.isArray(l.account_id) ? l.account_id[0] : null;
                const accLabel = Array.isArray(l.account_id) ? l.account_id[1] : "";
                const [tipo, tipoRotulo] = tipoDe(l);
                return {
                    id: l.id,
                    tipo, tipo_label: tipoRotulo,
                    date: l.date || "",
                    partner: Array.isArray(l.partner_id) ? l.partner_id[1] : "",
                    account: nameById[accId] || String(accLabel).replace(/^[\d.]+\s+/, ""),
                    reference: l.ref || "",
                    debit: l.debit || 0,    // entrada (verde)
                    credit: l.credit || 0   // saída (vermelho)
                };
            });
            return res.status(200).json({ result, accounts: accountsOut, limit: LIMIT });
        }

        // AÇÃO: DADOS DE APOIO PARA MONTAR UM NOVO PEDIDO DE VENDA (CONDIÇÕES DE PAGAMENTO, PRODUTOS, ARMAZÉNS)
        if (action === "get_sale_form_data") {
            // (sem a lista de todos os produtos: o painel carrega os produtos do armazém escolhido em seguida)
            const [paymentTerms, warehouses] = await Promise.all([
                lookups.paymentTerms().catch(() => []),
                lookups.warehouses().catch(() => [])
            ]);
            return res.status(200).json({ payment_terms: paymentTerms || [], products: [], warehouses: warehouses || [] });
        }

        // AÇÃO: DADOS DOS QR CODES (um por armazém). O código de cada local é calculado aqui com a QR_SECRET;
        // o navegador nunca recebe a senha, só os códigos prontos.
        if (action === "get_qr_links") {
            const segredo = process.env.QR_SECRET;
            if (!segredo || segredo.length < 16) {
                return res.status(400).json({ error: "QR_SECRET não está configurada neste projeto da Vercel (precisa ser a MESMA do site de autoatendimento)." });
            }
            const warehouses = await lookups.warehouses();
            const locais = (warehouses || []).map(w => ({
                id: w.id,
                name: w.name,
                token: crypto.createHmac("sha256", segredo).update("armazem:" + Number(w.id)).digest("base64url").slice(0, 16)
            }));
            const param = async chave => { try { return String((await execute("ir.config_parameter", "get_param", [chave])) || ""); } catch (e) { return ""; } };
            return res.status(200).json({
                url: await param("deuris.autoatendimento_url"),
                pix: await param("deuris.autoatendimento_pix"),
                locais
            });
        }

        // AÇÃO: GUARDAR ENDEREÇO DO SITE E CHAVE PIX (ficam no Odoo e valem para todos os computadores e para o site)
        if (action === "save_qr_config") {
            const url = String(body.url || "").trim().replace(/\/+$/, "");
            const pix = String(body.pix || "").trim();
            if (url && !/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/i.test(url)) {
                return res.status(400).json({ error: "Endereço inválido. Use algo como https://meu-site.vercel.app" });
            }
            if (pix.length > 140 || /[\u0000-\u001f]/.test(pix)) {
                return res.status(400).json({ error: "Chave Pix inválida." });
            }
            await execute("ir.config_parameter", "set_param", ["deuris.autoatendimento_url", url]);
            await execute("ir.config_parameter", "set_param", ["deuris.autoatendimento_pix", pix]);
            return res.status(200).json({ ok: true, url, pix });
        }

        // AÇÃO: BUSCAR ARMAZÉNS (LOCAIS DE ESTOQUE PARA VENDA)
        if (action === "get_warehouses") {
            const warehouses = await lookups.warehouses();
            return res.status(200).json({ result: warehouses || [] });
        }

        // AÇÃO: PRODUTOS COM ESTOQUE EM UM ARMAZÉM (para as linhas do pedido de venda)
        if (action === "get_warehouse_products") {
            const whId = Number(body.warehouse_id) || 0;
            if (!whId) return res.status(400).json({ error: "Armazém é obrigatório." });

            const whs = await execute("stock.warehouse", "read", [[whId]], { fields: ["view_location_id", "lot_stock_id"] });
            const wh = whs && whs[0];
            if (!wh) return res.status(404).json({ error: "Armazém não encontrado." });
            // usa o local de estoque do armazém (ex.: "CASA/Stock") e sublocais, o mesmo que aparece em Relatórios > Detailed Stock
            const rootLoc = Array.isArray(wh.lot_stock_id) ? wh.lot_stock_id[0] : wh.view_location_id[0];

            // estoque físico do armazém (locais internos dele e sublocais), somado por produto
            const qtyByProduct = await estoquePorProduto(rootLoc);
            const ids = Object.keys(qtyByProduct).map(Number);
            if (ids.length === 0) return res.status(200).json({ products: [] });

            // OBS: não usar order "display_name" aqui — é um campo calculado (não armazenado) e o Odoo rejeita a ordenação.
            // A ordem alfabética é feita aqui no servidor.
            const products = await execute("product.product", "search_read", [[["id", "in", ids], ["sale_ok", "=", true]]], {
                fields: ["id", "display_name", "list_price"]
            });
            const list = (products || [])
                .map(pr => ({ ...pr, stock_qty: qtyByProduct[pr.id] }))
                .sort((a, b) => (a.display_name || "").localeCompare(b.display_name || "", "pt-BR"));
            return res.status(200).json({ products: list });
        }

        // AÇÃO: LISTAR PROMOÇÕES (antes confere as datas: se alguma começou ou terminou, já aplica/devolve)
        if (action === "get_promotions") {
            let r;
            try { r = await processarPromocoes(); } catch (e) { r = { lista: await promoLer() }; }
            const lista = r.lista.slice().sort((a, b) => String(b.inicio).localeCompare(String(a.inicio)));
            return res.status(200).json({ result: lista, hoje: promoHoje() });
        }

        // Valida os dados de uma promoção (usado ao criar e ao editar). Devolve { erro } ou { dados }.
        const promoValidar = async (lista, ignorarId) => {
            const modo = String(body.modo || "");
            if (!PROMO_MODOS.has(modo)) return { erro: "Tipo de ajuste inválido." };
            const nome = String(body.nome || "").trim().slice(0, 80);
            if (!nome) return { erro: "Dê um nome à promoção." };
            const re = /^\d{4}-\d{2}-\d{2}$/;
            const inicio = String(body.inicio || ""), fim = String(body.fim || "");
            if (!re.test(inicio) || !re.test(fim)) return { erro: "Informe as datas de início e de fim." };
            if (fim < inicio) return { erro: "A data final não pode ser antes da inicial." };
            if (fim < promoHoje()) return { erro: "O período já passou." };
            const entrada = Array.isArray(body.itens) ? body.itens : [];
            if (!entrada.length) return { erro: "Escolha ao menos um produto." };
            const vistos = new Set();
            const itensIn = [];
            for (const x of entrada) {
                const id = Number(x && x.id), valor = Number(x && x.valor);
                if (!id || vistos.has(id)) continue;
                if (!(valor >= 0) || x.valor === "" || x.valor === null) return { erro: "Informe o valor do ajuste de todos os produtos (a partir de zero)." };
                vistos.add(id); itensIn.push({ id, valor });
            }
            const prods = await execute("product.template", "read", [itensIn.map(i => i.id), ["name", "list_price"]]);
            const info = {}; (prods || []).forEach(r => { info[r.id] = r; });
            // o preço-base é o do cadastro, ou o original guardado quando a promoção já está valendo naquele produto
            const atual = ignorarId ? lista.find(o => o.id === ignorarId) : null;
            const origAtual = {};
            if (atual && atual.status === "ativa") atual.itens.forEach(i => { if (i.aplicado && !i.devolvido) origAtual[i.id] = i.orig; });
            const itens = [];
            for (const i of itensIn) {
                const pr = info[i.id];
                if (!pr) return { erro: "Produto não encontrado (id " + i.id + ")." };
                const base = origAtual[i.id] !== undefined ? origAtual[i.id] : pr.list_price;
                if (promoCalc(base, modo, i.valor) < 0) return { erro: "\"" + pr.name + "\" ficaria com preço negativo. Ajuste o valor." };
                itens.push({ id: i.id, name: pr.name, valor: i.valor });
            }
            // o mesmo produto não pode estar em duas promoções que se cruzam no tempo
            const conflitos = [];
            lista.filter(o => o.id !== ignorarId && (o.status === "agendada" || o.status === "ativa") && o.inicio <= fim && o.fim >= inicio).forEach(o => {
                o.itens.forEach(oi => { if (!oi.pulado && vistos.has(oi.id)) conflitos.push(oi.name + " (" + o.nome + ")"); });
            });
            if (conflitos.length) return { erro: "Estes produtos já estão em outra promoção nesse período: " + conflitos.slice(0, 5).join(", ") + (conflitos.length > 5 ? " e mais " + (conflitos.length - 5) : "") + "." };
            return { dados: { nome, inicio, fim, modo, itens } };
        };

        // AÇÃO: DADOS DOS PRODUTOS DE UMA PROMOÇÃO (preço atual e custo, para o editor)
        if (action === "get_promotion_products") {
            const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
            if (!ids.length) return res.status(200).json({ result: [] });
            const prods = await execute("product.template", "read", [ids, ["name", "list_price", "standard_price"]]);
            return res.status(200).json({ result: prods || [] });
        }

        // AÇÃO: CRIAR PROMOÇÃO
        if (action === "create_promotion") {
            const lista = await promoLer();
            const v = await promoValidar(lista, null);
            if (v.erro) return res.status(400).json({ error: v.erro });
            const nova = { id: crypto.randomBytes(6).toString("hex"), ...v.dados, status: "agendada", criadaEm: promoHoje() };
            lista.push(nova);
            await promoGravar(lista);
            const r = await processarPromocoes(); // se começa hoje, já aplica
            const salva = r.lista.find(x => x.id === nova.id) || nova;
            return res.status(200).json({ success: true, promocao: salva });
        }

        // AÇÃO: EDITAR PROMOÇÃO (agendada ou em andamento)
        // Só nome/data final: ajusta e pronto. Mudou produtos, valores, tipo ou início: devolve os preços (se já valia) e reagenda.
        if (action === "update_promotion") {
            const lista = await promoLer();
            const pr = lista.find(x => x.id === String(body.id || ""));
            if (!pr) return res.status(404).json({ error: "Promoção não encontrada." });
            if (pr.status !== "agendada" && pr.status !== "ativa") return res.status(400).json({ error: "Promoção encerrada não pode ser editada. Use \"Duplicar\" para criar outra igual." });
            const v = await promoValidar(lista, pr.id);
            if (v.erro) return res.status(400).json({ error: v.erro });
            const d = v.dados;
            const mesmosItens = d.itens.length === pr.itens.length && d.itens.every(n => { const o = pr.itens.find(x => x.id === n.id); return o && Number(o.valor) === Number(n.valor); });
            const precoIgual = mesmosItens && d.modo === pr.modo && d.inicio === pr.inicio;
            if (precoIgual) {
                pr.nome = d.nome; pr.fim = d.fim;
            } else {
                if (pr.status === "ativa") await promoDevolver(pr);
                pr.nome = d.nome; pr.inicio = d.inicio; pr.fim = d.fim; pr.modo = d.modo; pr.itens = d.itens;
                pr.status = "agendada"; delete pr.iniciadaEm; delete pr.nota;
            }
            await promoGravar(lista);
            const r = await processarPromocoes();
            return res.status(200).json({ success: true, promocao: r.lista.find(x => x.id === pr.id) || pr });
        }

        // AÇÃO: CANCELAR PROMOÇÃO (se já estava valendo, devolve os preços)
        if (action === "cancel_promotion") {
            const lista = await promoLer();
            const pr = lista.find(x => x.id === String(body.id || ""));
            if (!pr) return res.status(404).json({ error: "Promoção não encontrada." });
            if (pr.status !== "agendada" && pr.status !== "ativa") return res.status(400).json({ error: "Esta promoção já está encerrada." });
            if (pr.status === "ativa") await promoDevolver(pr);
            pr.status = "cancelada"; pr.encerradaEm = promoHoje();
            await promoGravar(lista);
            return res.status(200).json({ success: true, promocao: pr });
        }

        // AÇÃO: ATUALIZAR PRODUTO
        if (action === "update_product") {
            const { product_id, name, list_price, standard_price, categ_id } = body;
            if (!product_id) return res.status(400).json({ error: "ID do produto é obrigatório." });

            const writeData = {};
            if (name) writeData.name = name;
            if (list_price !== undefined) writeData.list_price = Number(list_price);
            if (standard_price !== undefined) writeData.standard_price = Number(standard_price);
            if (categ_id) writeData.categ_id = Number(categ_id);

            // Validade (propriedade do produto): só mexe quando o campo vem na chamada; "" limpa a data
            if (body.expiry_date !== undefined) {
                const dataValidade = String(body.expiry_date || "").trim();
                if (dataValidade && !/^\d{4}-\d{2}-\d{2}$/.test(dataValidade)) return res.status(400).json({ error: "Data de validade inválida." });
                const semAcento = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
                const [tmpl] = await execute("product.template", "read", [[Number(product_id)], ["product_properties"]]);
                const props = Array.isArray(tmpl && tmpl.product_properties) ? tmpl.product_properties : [];
                const idx = props.findIndex(x => x && (semAcento(x.string) === "validade" || semAcento(x.name) === "validade"));
                if (idx < 0) return res.status(400).json({ error: "Este produto não tem a propriedade \"Validade\" (confira a categoria dele no Odoo)." });
                props[idx].value = dataValidade || false;
                writeData.product_properties = props;
            }

            await execute("product.template", "write", [[Number(product_id)], writeData]);
            _cache.delete("sale_products");
            _cache.delete("transfer_products");
            _cache.delete("product_categories");
            return res.status(200).json({ success: true });
        }

        // AÇÃO: EXCLUIR PEDIDO DE VENDA (SOMENTE ORÇAMENTO)
        if (action === "delete_sale_order") {
            const { order_id } = body;
            if (!order_id) {
                return res.status(400).json({ error: "ID do pedido é obrigatório." });
            }
            await execute("sale.order", "unlink", [[Number(order_id)]]);
            return res.status(200).json({ success: true });
        }

        // AÇÃO: CANCELAR PEDIDO DE VENDA
        if (action === "cancel_sale_order") {
            const { order_id } = body;
            if (!order_id) {
                return res.status(400).json({ error: "ID do pedido é obrigatório." });
            }
            const oid = Number(order_id);
            const ctx = { disable_cancel_warning: true };

            // O Odoo não deixa cancelar pedido BLOQUEADO: é preciso destravar antes.
            let estavaBloqueado = false;
            try {
                const info = await execute("sale.order", "read", [[oid]], { fields: ["state", "locked"] });
                estavaBloqueado = !!(info && info[0] && info[0].locked);
            } catch (e) {
                // versões do Odoo sem o campo "locked": o bloqueio era o estado "done"
                const info = await execute("sale.order", "read", [[oid]], { fields: ["state"] });
                estavaBloqueado = !!(info && info[0] && info[0].state === "done");
            }

            // Pagamentos e crédito usados nas faturas do pedido voltam para o cliente como crédito
            let creditoDevolvido = 0;
            const avisosCredito = [];
            let faturasDesfeitas = 0;
            try {
                const pedF = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids"] });
                const idsF = (pedF && pedF[0] && pedF[0].invoice_ids) || [];
                if (idsF.length > 0) {
                    const postadas = await execute("account.move", "search_read", [[["id", "in", idsF], ["state", "=", "posted"]]], { fields: ["id", "name", "amount_total", "amount_residual"] });
                    for (const f of (postadas || [])) {
                        const pago = r2c(Number(f.amount_total) - Number(f.amount_residual));
                        try {
                            if (pago > 0.004) {
                                const linhas = await execute("account.move.line", "search_read", [[["move_id", "=", f.id], LINHA_RECEBER_C]], { fields: ["id"] });
                                await execute("account.move.line", "remove_move_reconcile", [(linhas || []).map(l => l.id)]);
                                creditoDevolvido = r2c(creditoDevolvido + pago);
                            }
                            await execute("account.move", "button_draft", [[f.id]]);
                            await execute("account.move", "button_cancel", [[f.id]]);
                            faturasDesfeitas++;
                        } catch (e) {
                            avisosCredito.push("Não foi possível desfazer o pagamento da fatura " + f.name + ": " + e.message);
                        }
                    }
                }
            } catch (e) {
                avisosCredito.push("Não foi possível devolver o crédito ao cliente: " + e.message);
            }

            if (estavaBloqueado) {
                await execute("sale.order", "action_unlock", [[oid]]);
            }

            try {
                await execute("sale.order", "action_cancel", [[oid]], { context: ctx });
            } catch (e) {
                // se não deu para cancelar, devolve o pedido ao estado bloqueado em que estava
                if (estavaBloqueado) {
                    await execute("sale.order", "action_lock", [[oid]]).catch(() => {});
                }
                // as faturas já foram desfeitas antes deste passo: avisa com clareza o que ficou pela metade
                if (faturasDesfeitas > 0) {
                    throw new Error(e.message + " ATENÇÃO: o pedido NÃO foi cancelado, mas " + faturasDesfeitas + " fatura(s) dele já foram canceladas"
                        + (creditoDevolvido > 0.004 ? " e R$ " + creditoDevolvido.toFixed(2).replace(".", ",") + " foram devolvidos como crédito do cliente" : "")
                        + ". Confira o pedido no Odoo.");
                }
                throw e;
            }

            // Pedido cancelado: devolve ao estoque de origem o que já tinha sido entregue
            let devolvidos = [];
            let warnings = [];
            try {
                const r = await devolverEntregasDoPedido(oid);
                devolvidos = r.devolvidos;
                warnings = r.avisos;
            } catch (e) {
                warnings.push("Pedido cancelado, mas não foi possível devolver o item ao estoque: " + e.message + " Faça a devolução manualmente no Odoo.");
            }
            warnings.push(...avisosCredito);
            return res.status(200).json({ success: true, devolvidos, warnings, credito_devolvido: creditoDevolvido });
        }

        // ---- Reverter venda paga: analisa o que foi pago (pagamentos em contas x crédito do cliente) ----
        // Pagamento em conta = account.payment criado para ESTA fatura  -> será cancelado
        // Crédito do cliente = conciliação com um pagamento/nota que já existia -> só se desfaz a conciliação (o valor volta como crédito)
        const analisarPagamentosDaVenda = async (oid) => {
            const ped = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids", "state"] });
            if (!ped || !ped[0]) return null;
            const idsF = ped[0].invoice_ids || [];
            const faturas = idsF.length
                ? (await execute("account.move", "search_read", [[["id", "in", idsF], ["state", "=", "posted"]]], { fields: ["id", "name", "amount_total", "amount_residual"] })) || []
                : [];
            const resultado = [];
            for (const f of faturas) {
                const pago = r2c(Number(f.amount_total) - Number(f.amount_residual));
                if (pago <= 0.004) continue;
                const linhasF = (await execute("account.move.line", "search_read", [[["move_id", "=", f.id], LINHA_RECEBER_C]], { fields: ["id"] })) || [];
                const idsL = linhasF.map(l => l.id);
                if (idsL.length === 0) continue;
                const parciais = (await execute("account.partial.reconcile", "search_read", [["|", ["debit_move_id", "in", idsL], ["credit_move_id", "in", idsL]]], {
                    fields: ["id", "debit_move_id", "credit_move_id", "amount", "create_date"]
                })) || [];
                const contraDe = pa => (idsL.includes(pa.debit_move_id[0]) ? pa.credit_move_id[0] : pa.debit_move_id[0]);
                const linhasContra = parciais.length
                    ? (await execute("account.move.line", "read", [parciais.map(contraDe)], { fields: ["id", "move_id"] })) || []
                    : [];
                const moveDaLinha = {};
                linhasContra.forEach(l => { moveDaLinha[l.id] = l.move_id[0]; });

                const porMove = {};
                parciais.forEach(pa => {
                    const mid = moveDaLinha[contraDe(pa)];
                    if (!mid) return;
                    (porMove[mid] = porMove[mid] || []).push(pa);
                });

                const grupos = [];
                for (const mid of Object.keys(porMove).map(Number)) {
                    const pas = porMove[mid];
                    const valor = r2c(pas.reduce((t, pa) => t + Number(pa.amount), 0));
                    const pays = (await execute("account.payment", "search_read", [[["move_id", "=", mid]]], {
                        fields: ["id", "name", "amount", "state", "journal_id", "create_date", "reconciled_invoice_ids"]
                    }).catch(() => [])) || [];
                    let tipo = "credito", pay = null;
                    if (pays.length > 0) {
                        const p = pays[0];
                        const mv = (await execute("account.move", "read", [[mid]], { fields: ["ref"] }).catch(() => [])) || [];
                        const ref = String((mv[0] && mv[0].ref) || "");
                        const refBate = !!f.name && f.name !== "/" && ref.includes(f.name);
                        // pagamento registrado nesta fatura: conciliado no mesmo instante em que foi criado
                        const t0 = Date.parse(String(p.create_date).replace(" ", "T") + "Z");
                        const pertoNoTempo = pas.some(pa => Math.abs(Date.parse(String(pa.create_date).replace(" ", "T") + "Z") - t0) < 30000);
                        if (refBate || pertoNoTempo) { tipo = "pagamento"; pay = p; }
                    }
                    grupos.push({ moveId: mid, tipo, pay, parciais: pas, valor });
                }
                // pagamentos em conta primeiro, depois o crédito
                grupos.sort((a, b) => (a.tipo === "pagamento" ? 0 : 1) - (b.tipo === "pagamento" ? 0 : 1));
                resultado.push({ fatura: f, pago, grupos });
            }
            return resultado;
        };

        // AÇÃO: PRÉVIA DA REVERSÃO (só leitura): o que será cancelado e o que volta como crédito
        if (action === "preview_revert_sale") {
            const { order_id } = body;
            if (!order_id) return res.status(400).json({ error: "ID do pedido é obrigatório." });
            const analise = await analisarPagamentosDaVenda(Number(order_id));
            if (!analise) return res.status(404).json({ error: "Pedido de venda não encontrado." });
            const pagamentos = [];
            let credito = 0;
            analise.forEach(a => a.grupos.forEach(g => {
                if (g.tipo === "pagamento") pagamentos.push({ nome: g.pay.name, valor: g.valor, conta: Array.isArray(g.pay.journal_id) ? g.pay.journal_id[1] : "" });
                else credito = r2c(credito + g.valor);
            }));
            return res.status(200).json({ pagamentos, credito });
        }

        // AÇÃO: REVERTER VENDA PAGA — cancela TODOS os pagamentos em conta e devolve ao cliente, como crédito, o que foi pago com crédito
        if (action === "revert_sale_payments") {
            const { order_id } = body;
            if (!order_id) return res.status(400).json({ error: "ID do pedido é obrigatório." });
            const oid = Number(order_id);
            const analise = await analisarPagamentosDaVenda(oid);
            if (!analise) return res.status(404).json({ error: "Pedido de venda não encontrado." });
            if (analise.length === 0) return res.status(200).json({ success: true, cancelados: [], credito_devolvido: 0, nada: true });

            const cancelados = [];
            let creditoDevolvido = 0;
            let falha = null;
            for (const a of analise) {
                for (const g of a.grupos) {
                    try {
                        if (g.tipo === "pagamento") {
                            const outras = (g.pay.reconciled_invoice_ids || []).filter(id => id !== a.fatura.id);
                            if (outras.length > 0) throw new Error("ele também está ligado a outra fatura. Reverta pelo Odoo.");
                            if (g.pay.state !== "draft") await execute("account.payment", "action_draft", [[g.pay.id]]);
                            await execute("account.payment", "action_cancel", [[g.pay.id]]);
                            cancelados.push({ nome: g.pay.name, valor: g.valor, conta: Array.isArray(g.pay.journal_id) ? g.pay.journal_id[1] : "" });
                        } else {
                            // desfaz só a conciliação desta fatura: o valor volta a ser crédito do cliente
                            await execute("account.partial.reconcile", "unlink", [g.parciais.map(pa => pa.id)]);
                            creditoDevolvido = r2c(creditoDevolvido + g.valor);
                        }
                    } catch (e) {
                        falha = (g.tipo === "pagamento" ? "Não foi possível cancelar o pagamento " + (g.pay.name || "") + ": "
                                                        : "Não foi possível devolver o crédito ao cliente: ") + e.message;
                        break;
                    }
                }
                // a fatura sem nenhum pagamento continua LANÇADA (o Integrador a reabre sozinho quando precisar ajustar)
                // destrava pedido e entrega conforme o novo estado de pagamento (mesmo se algo falhou no meio)
                try { await sincronizarBloqueioEntregas(a.fatura.id); } catch (e) { /* melhor esforço */ }
                if (falha) break;
            }

            if (falha) {
                return res.status(500).json({ error: falha, cancelados, credito_devolvido: creditoDevolvido, parcial: cancelados.length > 0 || creditoDevolvido > 0 });
            }
            return res.status(200).json({ success: true, cancelados, credito_devolvido: creditoDevolvido });
        }

        // AÇÃO: REABRIR PEDIDO CANCELADO/CONFIRMADO COMO ORÇAMENTO (EDITÁVEL)
        if (action === "reopen_sale_order") {
            const { order_id } = body;
            if (!order_id) {
                return res.status(400).json({ error: "ID do pedido é obrigatório." });
            }
            try {
                await execute("sale.order", "action_cancel", [[Number(order_id)]]);
            } catch (e) { /* já pode estar cancelado */ }
            await execute("sale.order", "action_draft", [[Number(order_id)]]);
            return res.status(200).json({ success: true });
        }

        // AÇÃO: CRIAR/ATUALIZAR PEDIDO DE VENDA (E, OPCIONALMENTE, CONFIRMAR + BAIXAR ESTOQUE + FATURAR)
        if (action === "save_sale_order") {
            const { order_id, partner_id, due_date, order_date, invoice_date, warehouse_id, lines, confirm, removed_line_ids, note } = body;

            if (!partner_id) return res.status(400).json({ error: "Selecione um cliente para o pedido." });
            // contagem geral de estoque em andamento: não lança venda (orçamento sem confirmar pode)
            if (confirm) {
                let whId = warehouse_id;
                if (!whId && order_id) { const o = await execute("sale.order", "read", [[Number(order_id)]], { fields: ["warehouse_id"] }).catch(() => []); whId = o && o[0] && Array.isArray(o[0].warehouse_id) ? o[0].warehouse_id[0] : 0; }
                const bloq = await estoqueEmContagem(whId);
                if (bloq) return res.status(409).json({ error: bloq, estoque_em_contagem: true });
            }
            const validLines = (lines || []).filter(l => l.product_id);
            if (validLines.length === 0) return res.status(400).json({ error: "Adicione ao menos um produto ao pedido." });
            const erroLinhas = erroNasLinhas(validLines, true);
            if (erroLinhas) return res.status(400).json({ error: erroLinhas });

            let orderId = order_id ? Number(order_id) : null;

            const headerData = {
                partner_id: Number(partner_id),
                // "Condição de pagamento" fica sempre em branco no Odoo; o que vale é o vencimento
                payment_term_id: false,
                // O vencimento escolhido fica guardado no campo "Expiração" do pedido (validity_date)
                // até a fatura ser criada, quando ele é copiado para a "Data de vencimento" da fatura
                validity_date: due_date || false
            };
            if (warehouse_id) headerData.warehouse_id = Number(warehouse_id);
            // "Lançamento" = "Data do pedido" do Odoo (data e hora em UTC)
            if (order_date) headerData.date_order = order_date;
            // Observações do pedido (campo "Termos e condições"/nota do Odoo)
            if (note !== undefined) headerData.note = observacaoParaHtml(note);

            if (!orderId) {
                headerData.order_line = validLines.map(l => [0, 0, {
                    product_id: Number(l.product_id),
                    product_uom_qty: Number(l.qty),
                    price_unit: Number(l.price),
                    discount: Number(l.discount) || 0
                }]);
                orderId = await execute("sale.order", "create", [headerData]);
            } else {
                // Uma única escrita no pedido (remove + atualiza + cria linhas), como o próprio Odoo faz
                const lineCommands = [];
                for (const rid of (removed_line_ids || [])) {
                    lineCommands.push([2, Number(rid), 0]);
                }
                for (const l of validLines) {
                    const lineVals = {
                        product_id: Number(l.product_id),
                        product_uom_qty: Number(l.qty),
                        price_unit: Number(l.price),
                        discount: Number(l.discount) || 0
                    };
                    lineCommands.push(l.id ? [1, Number(l.id), lineVals] : [0, 0, lineVals]);
                }
                if (lineCommands.length > 0) headerData.order_line = lineCommands;

                await execute("sale.order", "write", [[orderId], headerData]);
            }

            let warnings = [];
            let invoiceId = null;

            if (confirm) {
                try {
                    await execute("sale.order", "action_confirm", [[orderId]]);
                } catch (e) {
                    return res.status(200).json({ success: true, id: orderId, warnings: ["Pedido salvo, mas não foi possível confirmá-lo: " + e.message] });
                }

                // O Odoo troca a "Data do pedido" pela data/hora da confirmação; devolve a data escolhida em "Lançamento"
                if (order_date) {
                    try {
                        await execute("sale.order", "write", [[orderId], { date_order: order_date }]);
                    } catch (e) {
                        warnings.push("Pedido confirmado, mas não foi possível manter a data de lançamento escolhida: " + e.message);
                    }
                }

                // Tenta validar a(s) entrega(s) geradas, definindo a quantidade feita = quantidade pedida,
                // para baixar de fato o estoque do local/armazém escolhido
                try {
                    const pickings = await execute("stock.picking", "search_read", [[["sale_id", "=", orderId], ["state", "not in", ["done", "cancel"]]]], {
                        fields: ["id"]
                    });
                    for (const p of (pickings || [])) {
                        try {
                            const moves = await execute("stock.move", "search_read", [[["picking_id", "=", p.id]]], { fields: ["id", "product_uom_qty"] });
                            for (const mv of (moves || [])) {
                                try {
                                    await execute("stock.move", "write", [[mv.id], { quantity: mv.product_uom_qty }]);
                                } catch (e2) {
                                    await execute("stock.move", "write", [[mv.id], { quantity_done: mv.product_uom_qty }]).catch(() => {});
                                }
                            }
                            await validarPickingComAssistentes(p.id);
                        } catch (e) {
                            warnings.push("Pedido confirmado, mas a entrega #" + p.id + " não pôde ser concluída automaticamente (" + e.message + "). Finalize-a no Odoo para baixar o estoque.");
                        }
                    }
                } catch (e) {
                    warnings.push("Não foi possível localizar a entrega gerada pelo pedido.");
                }

                // Deixa a entrega concluída e o pedido DESBLOQUEADOS (só travam quando a fatura for paga)
                try {
                    await definirBloqueioEntregas(orderId, false);
                } catch (e) {
                    warnings.push("Pedido confirmado, mas não foi possível deixar a entrega desbloqueada: " + e.message);
                }
                try {
                    await definirBloqueioPedido(orderId, false);
                } catch (e) {
                    warnings.push("Pedido confirmado, mas não foi possível deixar o pedido destravado: " + e.message);
                }

                // Gera a fatura (equivalente a "Fatura normal" no Odoo) e já a lança.
                try {
                    // garante que o pedido siga sem condição de pagamento (o Odoo pode preencher pelo cliente)
                    await execute("sale.order", "write", [[orderId], { payment_term_id: false }]).catch(() => {});
                    const invoiceIds = await criarFaturasDoPedido(orderId);
                    if (invoiceIds && invoiceIds.length > 0) {
                        invoiceId = invoiceIds[0];
                        await applyForcedAccountToInvoice(invoiceId);
                        try {
                            await aplicarVencimentoNaFatura(invoiceId, due_date);
                        } catch (e) {
                            warnings.push("Fatura criada, mas não foi possível definir a data de vencimento: " + e.message);
                        }
                        // "Data da fatura" = "Lançamento" escolhido na tela
                        try {
                            await aplicarDataNaFatura(invoiceId, invoice_date);
                        } catch (e) {
                            warnings.push("Fatura criada, mas não foi possível definir a data da fatura: " + e.message);
                        }
                        // A fatura já nasce LANÇADA (data = data do pedido). Para ajustes o Integrador a reabre e relança sozinho.
                        await sincronizarDataDaFatura(orderId).catch(() => {});
                        const avLanc = await lancarFaturaNova(invoiceId);
                        if (avLanc) warnings.push("Fatura criada, mas não foi possível lançá-la (ela segue Provisória): " + avLanc);
                    } else {
                        warnings.push("Pedido confirmado, mas ainda não havia nada a faturar. Use o botão \"Gerar Fatura\" no pedido depois de confirmar a entrega.");
                    }
                } catch (e) {
                    warnings.push("Pedido confirmado, mas não foi possível gerar a fatura automaticamente: " + e.message);
                }
            }

            return res.status(200).json({ success: true, id: orderId, invoice_id: invoiceId, warnings });
        }

        // AÇÃO: ALTERAR "LANÇAMENTO" (DATA DO PEDIDO) E VENCIMENTO DE UM PEDIDO, MESMO JÁ CONFIRMADO
        if (action === "update_sale_dates") {
            const { order_id, order_date, due_date } = body;
            if (!order_id) return res.status(400).json({ error: "ID do pedido é obrigatório." });
            const oid = Number(order_id);

            const vals = { validity_date: due_date || false };
            if (order_date) vals.date_order = order_date;
            try {
                await execute("sale.order", "write", [[oid], vals]);
            } catch (e) {
                return res.status(500).json({ error: "Não foi possível alterar as datas do pedido: " + e.message });
            }

            // O vencimento também vai para a(s) fatura(s) do pedido que não estejam canceladas
            const warnings = [];
            if (due_date) {
                try {
                    const ped = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids"] });
                    const ids = (ped && ped[0] && ped[0].invoice_ids) || [];
                    if (ids.length > 0) {
                        const faturas = await execute("account.move", "search_read", [[["id", "in", ids], ["state", "!=", "cancel"]]], { fields: ["id", "name"] });
                        for (const f of (faturas || [])) {
                            try {
                                await aplicarVencimentoNaFatura(f.id, due_date);
                            } catch (e) {
                                warnings.push("Datas do pedido salvas, mas não foi possível alterar o vencimento da fatura " + f.name + ": " + e.message);
                            }
                        }
                    }
                } catch (e) {
                    warnings.push("Datas do pedido salvas, mas não foi possível atualizar a fatura: " + e.message);
                }
            }
            // a data da fatura acompanha a data do pedido
            try { (await sincronizarDataDaFatura(oid)).forEach(a => warnings.push(a)); }
            catch (e) { warnings.push("Datas do pedido salvas, mas não foi possível atualizar a data da fatura: " + e.message); }
            return res.status(200).json({ success: true, warnings });
        }

        // AÇÃO: TROCAR O CLIENTE DE UMA VENDA JÁ LANÇADA (só o cliente; valores, produtos e datas não mudam)
        if (action === "change_sale_partner") {
            const oid = Number(body.order_id), novoId = Number(body.partner_id);
            if (!oid || !novoId) return res.status(400).json({ error: "Pedido e novo cliente são obrigatórios." });
            const ped = ((await execute("sale.order", "read", [[oid]], { fields: ["name", "state", "partner_id", "partner_invoice_id", "partner_shipping_id", "invoice_ids", "picking_ids"] })) || [])[0];
            if (!ped) return res.status(404).json({ error: "Pedido não encontrado." });
            if (ped.state === "cancel") return res.status(400).json({ error: "Pedido cancelado não pode ter o cliente trocado." });
            const antigoId = Array.isArray(ped.partner_id) ? ped.partner_id[0] : ped.partner_id;
            const antigoNome = Array.isArray(ped.partner_id) ? ped.partner_id[1] : "";
            if (antigoId === novoId) return res.status(400).json({ error: "Esse já é o cliente do pedido." });
            const novo = ((await execute("res.partner", "read", [[novoId]], { fields: ["name"] }).catch(() => [])) || [])[0];
            if (!novo) return res.status(404).json({ error: "Novo cliente não encontrado." });

            // Trava: faturas ativas do pedido. Qualquer pagamento, ou fatura já lançada, impede a troca.
            const faturas = (ped.invoice_ids || []).length
                ? (await execute("account.move", "search_read", [[["id", "in", ped.invoice_ids], ["state", "!=", "cancel"]]], { fields: CAMPOS_FATURA_ESTADO })) || []
                : [];
            const comPagamento = faturas.some(f => ["paid", "in_payment", "partial", "reversed"].includes(f.payment_state) || (f.state === "posted" && Number(f.amount_residual) < Number(f.amount_total) - 0.004));
            if (comPagamento) return res.status(409).json({ error: "Esta venda já tem pagamento. Para trocar o cliente, estorne o pagamento primeiro.", codigo: "TEM_PAGAMENTO" });
            // fatura lançada sem pagamento é reaberta por baixo dos panos; só bloqueia lançada que não dê para reabrir
            if (faturas.some(f => f.state === "posted" && !faturaLancadaSemPagamento(f))) return res.status(409).json({ error: "A fatura desta venda já está lançada, por isso o cliente não pode ser trocado por aqui.", codigo: "FATURA_LANCADA" });

            const valsPedido = { partner_id: novoId };
            if ((Array.isArray(ped.partner_invoice_id) ? ped.partner_invoice_id[0] : ped.partner_invoice_id) === antigoId) valsPedido.partner_invoice_id = novoId;
            if ((Array.isArray(ped.partner_shipping_id) ? ped.partner_shipping_id[0] : ped.partner_shipping_id) === antigoId) valsPedido.partner_shipping_id = novoId;
            const valsVoltar = { partner_id: antigoId };
            if (valsPedido.partner_invoice_id) valsVoltar.partner_invoice_id = antigoId;
            if (valsPedido.partner_shipping_id) valsVoltar.partner_shipping_id = antigoId;

            try {
                await execute("sale.order", "write", [[oid], valsPedido]);
            } catch (e) {
                return res.status(500).json({ error: "Não foi possível trocar o cliente do pedido: " + e.message });
            }
            const feitas = [];
            const trocarNaFatura = async (id, parceiro) => {
                const f = faturas.find(x => x.id === id);
                if (f && faturaLancadaSemPagamento(f)) await comFaturaReaberta(id, () => execute("account.move", "write", [[id], { partner_id: parceiro }]));
                else await execute("account.move", "write", [[id], { partner_id: parceiro }]);
            };
            try {
                for (const f of faturas) { await trocarNaFatura(f.id, novoId); feitas.push(f.id); }
            } catch (e) {
                // desfaz para não deixar pedido e fatura com clientes diferentes
                for (const id of feitas) await trocarNaFatura(id, antigoId).catch(() => {});
                await execute("sale.order", "write", [[oid], valsVoltar]).catch(() => {});
                return res.status(500).json({ error: "Não foi possível trocar o cliente na fatura; nada foi alterado. " + e.message });
            }
            const warnings = [];
            try {
                const picks = (ped.picking_ids || []).length ? (await execute("stock.picking", "search_read", [[["id", "in", ped.picking_ids], ["state", "!=", "cancel"]]], { fields: ["id"] })) || [] : [];
                for (const pk of picks) await execute("stock.picking", "write", [[pk.id], { partner_id: novoId }]);
            } catch (e) {
                warnings.push("Cliente trocado, mas não foi possível atualizar a entrega do estoque: " + e.message);
            }
            await execute("sale.order", "message_post", [[oid]], { body: "Cliente alterado de " + antigoNome + " para " + novo.name + " (Integrador)." }).catch(() => {});
            return res.status(200).json({ success: true, partner: { id: novoId, name: novo.name }, warnings });
        }

        // AÇÃO: ALTERAR LINHAS (ADICIONAR / EXCLUIR / MUDAR QUANTIDADE) E DATAS DE UM PEDIDO JÁ CONFIRMADO
        if (action === "update_sale_lines") {
            const { order_id, lines, removed_line_ids, order_date, due_date, note } = body;
            if (!order_id) return res.status(400).json({ error: "ID do pedido é obrigatório." });
            const oid = Number(order_id);
            {
                const o = await execute("sale.order", "read", [[oid]], { fields: ["warehouse_id"] }).catch(() => []);
                const bloq = await estoqueEmContagem(o && o[0] && Array.isArray(o[0].warehouse_id) ? o[0].warehouse_id[0] : 0);
                if (bloq) return res.status(409).json({ error: bloq, estoque_em_contagem: true });
            }
            const comProduto = (lines || []).filter(l => l && l.product_id);
            const erroLinhasUp = erroNasLinhas(comProduto.filter(l => !l.id), true) || erroNasLinhas(comProduto.filter(l => l.id), false);
            if (erroLinhasUp) return res.status(400).json({ error: erroLinhasUp });

            // linhas atuais do pedido: só escreve quantidade nas linhas que realmente mudaram
            const atuais = await execute("sale.order.line", "search_read", [[["order_id", "=", oid], ["display_type", "=", false]]], { fields: ["id", "product_uom_qty", "qty_delivered", "discount"] });
            const qtdAtual = {};
            const entregueAtual = {};
            const descAtual = {};
            (atuais || []).forEach(l => { qtdAtual[l.id] = l.product_uom_qty; entregueAtual[l.id] = Number(l.qty_delivered) || 0; descAtual[l.id] = Number(l.discount) || 0; });

            const cmds = [];
            for (const rid of (removed_line_ids || [])) {
                cmds.push([2, Number(rid), 0]);
            }
            for (const l of (lines || [])) {
                if (!l.product_id) continue;
                if (l.id) {
                    const nova = Number(l.qty);
                    const upd = {};
                    if (qtdAtual[Number(l.id)] !== nova) upd.product_uom_qty = nova;
                    const novoDesc = Number(l.discount) || 0;
                    if (Math.abs((descAtual[Number(l.id)] || 0) - novoDesc) > 0.000001) upd.discount = novoDesc;
                    if (Object.keys(upd).length > 0) cmds.push([1, Number(l.id), upd]);
                } else {
                    cmds.push([0, 0, {
                        product_id: Number(l.product_id),
                        product_uom_qty: Number(l.qty),
                        price_unit: Number(l.price),
                        discount: Number(l.discount) || 0
                    }]);
                }
            }

            // Pedido BLOQUEADO não aceita mudar produto/desconto/linhas: destrava antes e trava de novo no fim
            let estavaBloqueado = false;
            if (cmds.length > 0) {
                try {
                    const info = await execute("sale.order", "read", [[oid]], { fields: ["state", "locked"] });
                    estavaBloqueado = !!(info && info[0] && info[0].locked);
                } catch (e) {
                    try {
                        const info = await execute("sale.order", "read", [[oid]], { fields: ["state"] });
                        estavaBloqueado = !!(info && info[0] && info[0].state === "done");
                    } catch (e2) { /* segue */ }
                }
                if (estavaBloqueado) {
                    try { await execute("sale.order", "action_unlock", [[oid]]); } catch (e) { estavaBloqueado = false; }
                }
            }
            // Fatura lançada e sem pagamento: volta a Provisória por baixo dos panos enquanto o pedido é ajustado
            // (e é lançada de novo em religar(), em qualquer saída). Fatura com pagamento nunca é reaberta.
            let faturasReabertas = [];
            if (cmds.length > 0) {
                try { faturasReabertas = await reabrirFaturasLivres(oid); }
                catch (e) {
                    if (estavaBloqueado) { try { await execute("sale.order", "action_lock", [[oid]]); } catch (e2) { /* ignora */ } }
                    return res.status(400).json({ error: "Não foi possível preparar a fatura para o ajuste: " + e.message });
                }
            }
            let avisosRelancar = [];
            const religar = async () => {
                if (estavaBloqueado) { try { await execute("sale.order", "action_lock", [[oid]]); } catch (e) { /* ignora */ } }
                if (faturasReabertas.length) { avisosRelancar = await relancarFaturas(faturasReabertas); faturasReabertas = []; }
            };

            // O Odoo não deixa reduzir/remover no pedido o que já foi entregue. Então, ANTES de alterar o pedido,
            // espelha a redução na entrega concluída (que é editável): a quantidade da entrega passa a ser a nova.
            const reducoes = []; // [id da linha, nova quantidade]
            for (const rid of (removed_line_ids || [])) {
                if ((entregueAtual[Number(rid)] || 0) > 0) reducoes.push([Number(rid), 0]);
            }
            for (const l of (lines || [])) {
                if (!l.product_id || !l.id) continue;
                const nova = Number(l.qty);
                if (nova < (entregueAtual[Number(l.id)] || 0)) reducoes.push([Number(l.id), nova]);
            }
            if (reducoes.length > 0) {
                try { await definirBloqueioEntregas(oid, false); } catch (e) { /* segue mesmo assim */ }
                const movs = await execute("stock.move", "search_read", [[
                    ["sale_line_id", "in", reducoes.map(r => r[0])], ["state", "=", "done"], ["picking_code", "=", "outgoing"]
                ]], { fields: ["id", "sale_line_id"] }).catch(async () => {
                    return await execute("stock.move", "search_read", [[["sale_line_id", "in", reducoes.map(r => r[0])], ["state", "=", "done"]]], { fields: ["id", "sale_line_id"] });
                });
                for (const [lid, nova] of reducoes) {
                    for (const mv of (movs || []).filter(m => Array.isArray(m.sale_line_id) && m.sale_line_id[0] === lid)) {
                        try {
                            try {
                                await execute("stock.move", "write", [[mv.id], { product_uom_qty: nova, quantity: nova }]);
                            } catch (e1) {
                                await execute("stock.move", "write", [[mv.id], { product_uom_qty: nova }]);
                                await execute("stock.move", "write", [[mv.id], { quantity: nova }]);
                            }
                        } catch (e) {
                            await religar();
                            return res.status(400).json({ error: "Não foi possível reduzir a quantidade na entrega antes de alterar o pedido: " + e.message });
                        }
                    }
                }
            }

            const vals = { validity_date: due_date || false };
            if (order_date) vals.date_order = order_date;
            if (note !== undefined) vals.note = observacaoParaHtml(note);
            if (cmds.length > 0) vals.order_line = cmds;
            try {
                // "skip_procurement" pede ao Odoo para não criar entrega nova a cada ajuste
                await execute("sale.order", "write", [[oid], vals], { context: { skip_procurement: true } });
            } catch (e) {
                await religar();
                return res.status(400).json({ error: "Não foi possível alterar o pedido: " + e.message });
            }

            const warnings = [];

            // Mantém uma única entrega, igual ao pedido (produto e quantidade)
            if (cmds.length > 0) {
                try {
                    const avisosEntrega = await sincronizarEntregaComPedido(oid);
                    avisosEntrega.forEach(a => warnings.push(a));
                } catch (e) {
                    warnings.push("Pedido alterado, mas não foi possível ajustar a entrega: " + e.message);
                }
            }

            // Fatura provisória acompanha o pedido (a fatura só é lançada quando o pagamento for confirmado)
            if (cmds.length > 0) {
                try {
                    await sincronizarFaturaProvisoriaComPedido(oid);
                } catch (e) {
                    warnings.push("Pedido alterado, mas não foi possível atualizar a fatura provisória: " + e.message);
                }
            }

            // O vencimento também vai para a(s) fatura(s) do pedido que não estejam canceladas
            if (due_date) {
                try {
                    const ped = await execute("sale.order", "read", [[oid]], { fields: ["invoice_ids"] });
                    const ids = (ped && ped[0] && ped[0].invoice_ids) || [];
                    if (ids.length > 0) {
                        const faturas = await execute("account.move", "search_read", [[["id", "in", ids], ["state", "!=", "cancel"]]], { fields: ["id", "name"] });
                        for (const f of (faturas || [])) {
                            try {
                                await aplicarVencimentoNaFatura(f.id, due_date);
                            } catch (e) {
                                warnings.push("Não foi possível alterar o vencimento da fatura " + f.name + ": " + e.message);
                            }
                        }
                    }
                } catch (e) {
                    warnings.push("Não foi possível atualizar o vencimento da fatura: " + e.message);
                }
            }

            if (order_date) {
                try { (await sincronizarDataDaFatura(oid)).forEach(a => warnings.push(a)); }
                catch (e) { warnings.push("Pedido alterado, mas não foi possível atualizar a data da fatura: " + e.message); }
            }
            // relança a fatura antes de conferir o "faturado" (o Odoo só conta faturas lançadas)
            await religar();

            // Se mexeu nas linhas, avisa o que ainda não acompanha o pedido (entrega e fatura)
            if (cmds.length > 0) {
                try {
                    const depois = await execute("sale.order.line", "search_read", [[["order_id", "=", oid], ["display_type", "=", false]]], { fields: ["product_id", "product_uom_qty", "qty_delivered", "qty_invoiced"] });
                    const difEntrega = (depois || []).filter(l => Number(l.qty_delivered) !== Number(l.product_uom_qty));
                    const difFatura = (depois || []).filter(l => Number(l.qty_invoiced) !== Number(l.product_uom_qty));
                    if (difFatura.length > 0) {
                        warnings.push("A fatura ainda não acompanha estas linhas: " + difFatura.map(l => (Array.isArray(l.product_id) ? l.product_id[1] : "") + " (pedido " + l.product_uom_qty + ", faturado " + l.qty_invoiced + ")").join("; ") + ". Ajuste a fatura.");
                    }
                } catch (e) { /* aviso é só informativo */ }
            }

            avisosRelancar.forEach(a => warnings.push(a));
            return res.status(200).json({ success: true, warnings });
        }

        // AÇÃO: GERAR A FATURA (RASCUNHO) DE UM PEDIDO JÁ CONFIRMADO (CASO AINDA NÃO TENHA FATURA)
        if (action === "create_sale_invoice") {
            const { order_id } = body;
            if (!order_id) return res.status(400).json({ error: "ID do pedido é obrigatório." });

            try {
                const invoiceIds = await criarFaturasDoPedido(order_id);
                if (!invoiceIds || invoiceIds.length === 0) {
                    const diag = await diagnosticarPedidoSemFatura(order_id);
                    return res.status(400).json({ error: "Não foi possível gerar a fatura para este pedido." + diag });
                }
                await applyForcedAccountToInvoice(invoiceIds[0]);
                try {
                    const ped = await execute("sale.order", "read", [[Number(order_id)]], { fields: ["validity_date"] });
                    await aplicarVencimentoNaFatura(invoiceIds[0], ped && ped[0] && ped[0].validity_date);
                } catch (e) { /* o vencimento pode ser ajustado na fatura */ }
                await sincronizarDataDaFatura(order_id).catch(() => {});
                const avLanc = await lancarFaturaNova(invoiceIds[0]);
                return res.status(200).json({ success: true, invoice_id: invoiceIds[0], warnings: avLanc ? ["Fatura criada, mas não foi possível lançá-la (ela segue Provisória): " + avLanc] : [] });
            } catch (e) {
                const diag = await diagnosticarPedidoSemFatura(order_id);
                return res.status(500).json({ error: "Erro ao gerar a fatura: " + e.message + diag });
            }
        }

        // AÇÃO: DETALHES DE UMA FATURA (TELA DE REVISÃO ANTES DE LANÇAR)
        if (action === "get_invoice_detail") {
            const { invoice_id } = body;
            if (!invoice_id) return res.status(400).json({ error: "ID da fatura é obrigatório." });

            const [invoices, lines] = await Promise.all([
                execute("account.move", "search_read", [[["id", "=", Number(invoice_id)]]], {
                    fields: ["id", "name", "partner_id", "invoice_payment_term_id", "invoice_date", "invoice_date_due", "state", "payment_state", "amount_total", "amount_residual", "invoice_line_ids"]
                }),
                execute("account.move.line", "search_read", [[["move_id", "=", Number(invoice_id)], ["display_type", "=", "product"]]], {
                    fields: ["id", "product_id", "quantity", "discount", "price_unit", "price_subtotal", "price_total"]
                }).catch(() => [])
            ]);
            if (!invoices || invoices.length === 0) return res.status(404).json({ error: "Fatura não encontrada." });
            const invoice = invoices[0];

            return res.status(200).json({ invoice, lines: lines || [] });
        }

        // AÇÃO: ATUALIZAR DATA/DESCONTO DA FATURA (SOMENTE ENQUANTO ELA ESTIVER EM RASCUNHO)
        if (action === "update_invoice_detail") {
            const { invoice_id, invoice_date, due_date, lines } = body;
            if (!invoice_id) return res.status(400).json({ error: "ID da fatura é obrigatório." });
            // como diz o título desta ação: só enquanto a fatura estiver em rascunho (Provisória)
            const faturaAtual = await execute("account.move", "read", [[Number(invoice_id)]], { fields: CAMPOS_FATURA_ESTADO });
            if (!faturaAtual || !faturaAtual[0]) return res.status(404).json({ error: "Fatura não encontrada." });
            // Provisória, ou lançada sem pagamento (aí o Integrador reabre, edita e relança sozinho)
            if (faturaAtual[0].state !== "draft" && !faturaLancadaSemPagamento(faturaAtual[0])) return res.status(400).json({ error: "Só é possível alterar uma fatura enquanto ela estiver Provisória (rascunho)." });
            if ((lines || []).some(l => l && l.id && (!Number.isFinite(Number(l.discount || 0)) || Number(l.discount || 0) < 0 || Number(l.discount || 0) > 100))) {
                return res.status(400).json({ error: "Desconto inválido (use de 0% a 100%)." });
            }

            const avisosFatura = [];
            const executarEdicao = async () => {
            const moveVals = {};
            // a data da fatura é sempre a do pedido (campo da tela é só informativo); só vale a recebida se não houver pedido ligado
            const pedsDaFatura = (await execute("sale.order", "search_read", [[["invoice_ids", "in", [Number(invoice_id)]]]], { fields: ["id"] }).catch(() => [])) || [];
            if (invoice_date && pedsDaFatura.length === 0) moveVals.invoice_date = invoice_date;
            if (due_date) moveVals.invoice_date_due = due_date;
            const discountCommands = (lines || []).filter(l => l.id).map(l => [1, Number(l.id), { discount: Number(l.discount) || 0 }]);
            if (discountCommands.length > 0) moveVals.invoice_line_ids = discountCommands;
            if (Object.keys(moveVals).length > 0) {
                await execute("account.move", "write", [[Number(invoice_id)], moveVals]);
            }

            await applyForcedAccountToInvoice(Number(invoice_id));
            for (const p of pedsDaFatura) await sincronizarDataDaFatura(p.id).catch(() => {});

            // A fatura provisória acompanha o pedido. Então o desconto mudado aqui também vai para a linha do pedido;
            // sem isso, na próxima sincronização o desconto do pedido voltaria por cima do que foi digitado na fatura.
            const linhasComId = (lines || []).filter(l => l && l.id);
            if (linhasComId.length > 0) {
                try {
                    const ml = await execute("account.move.line", "read", [linhasComId.map(l => Number(l.id))], { fields: ["id", "sale_line_ids"] });
                    for (const m of (ml || [])) {
                        const sids = m.sale_line_ids || [];
                        if (sids.length === 0) continue;
                        const novo = Number((linhasComId.find(l => Number(l.id) === m.id) || {}).discount) || 0;
                        try {
                            await execute("sale.order.line", "write", [sids, { discount: novo }], { context: { skip_procurement: true } });
                        } catch (e) {
                            avisosFatura.push("Desconto salvo na fatura, mas não foi possível copiá-lo para o pedido: " + e.message);
                        }
                    }
                } catch (e) { /* melhor esforço */ }
            }
            };
            try {
                if (faturaAtual[0].state === "draft") await executarEdicao();
                else await comFaturaReaberta(Number(invoice_id), executarEdicao);
            } catch (e) {
                return res.status(500).json({ error: "Não foi possível salvar a fatura: " + e.message });
            }

            return res.status(200).json({ success: true, warnings: avisosFatura });
        }

        // AÇÃO: LANÇAR (CONFIRMAR) A FATURA
        if (action === "post_sale_invoice") {
            const { invoice_id } = body;
            if (!invoice_id) return res.status(400).json({ error: "ID da fatura é obrigatório." });
            try {
                const st = await execute("account.move", "read", [[Number(invoice_id)]], { fields: ["state"] });
                if (st && st[0] && st[0].state === "posted") return res.status(200).json({ success: true }); // já lançada
                await definirDiarioVendasSemNF(invoice_id);
                await execute("account.move", "action_post", [[Number(invoice_id)]]);
                return res.status(200).json({ success: true });
            } catch (e) {
                return res.status(500).json({ error: "Erro ao lançar a fatura: " + e.message });
            }
        }

        // AÇÃO: ADICIONAR / RETIRAR CRÉDITO DO CLIENTE (sem pedido de venda)
        if (action === "save_customer_credit") {
            const { partner_id, partner_name, operation, amount, journal_id, date } = body;
            const valor = r2c(amount);
            if (operation !== "add" && operation !== "remove") return res.status(400).json({ error: "Tipo de operação inválido." });
            if (!(valor > 0)) return res.status(400).json({ error: "Informe um valor maior que zero." });
            if (!journal_id) return res.status(400).json({ error: "Selecione a conta." });

            // Só contas do tipo "Banco e caixa"
            const contasOk = await getPaymentAccounts();
            if (!contasOk.some(a => a.has_journal && a.id === Number(journal_id))) {
                return res.status(400).json({ error: "Conta inválida: só são permitidas contas do tipo Banco e caixa." });
            }

            // Cliente: usa o informado/existente; se não existir, cria o cadastro
            let pid = Number(partner_id) || 0;
            let nome = String(partner_name || "").trim();
            let criado = false;
            if (!pid) {
                if (!nome) return res.status(400).json({ error: "Informe o nome do cliente." });
                // % e _ digitados no nome são curingas no "=ilike": escapa para casar só o nome exato
                const nomeExato = nome.replace(/[\\%_]/g, "\\$&");
                const achados = await execute("res.partner", "search_read", [[["name", "=ilike", nomeExato]]], { fields: ["id", "name"], limit: 1 });
                if (achados && achados.length > 0) { pid = achados[0].id; nome = achados[0].name; }
                else {
                    if (operation === "remove") return res.status(400).json({ error: "Cliente não encontrado: não há crédito para retirar." });
                    pid = await criarClienteComContaReceber({ name: nome, customer_rank: 1 });
                    criado = true;
                }
            } else {
                const pr = await execute("res.partner", "read", [[pid]], { fields: ["name"] });
                if (!pr || !pr[0]) return res.status(404).json({ error: "Cliente não encontrado." });
                nome = pr[0].name;
            }
            if (nome.trim().toUpperCase() === "CLIENTE") {
                return res.status(400).json({ error: 'Não é possível guardar crédito no cliente genérico "CLIENTE". Informe o nome do cliente.' });
            }

            const saldoAntes = await saldoCredito(pid);
            if (operation === "remove" && valor > saldoAntes + 0.005) {
                return res.status(400).json({ error: "O cliente só tem R$ " + saldoAntes.toFixed(2).replace(".", ",") + " de crédito." });
            }

            // Observação: "Crédito adicionado para NOME" / "Crédito retirado de NOME"
            const observacao = operation === "add" ? "Crédito adicionado para " + nome : "Crédito retirado de " + nome;
            const dados = await onlyExistingFields("account.payment", {
                payment_type: operation === "add" ? "inbound" : "outbound",
                partner_type: "customer",
                partner_id: pid,
                amount: valor,
                journal_id: Number(journal_id),
                memo: observacao,
                ref: observacao,
                date: date || undefined
            });
            let paymentId = null;
            try {
                paymentId = await execute("account.payment", "create", [dados]);
                await execute("account.payment", "action_post", [[paymentId]]);

                await anotarPagamento(paymentId, observacao);

                if (operation === "remove") {
                    // a saída (débito do cliente) é abatida contra os créditos em aberto
                    const pg = await execute("account.payment", "read", [[paymentId]], { fields: ["move_id"] });
                    const moveId = pg && pg[0] && Array.isArray(pg[0].move_id) ? pg[0].move_id[0] : null;
                    const deb = moveId ? await execute("account.move.line", "search_read", [[["move_id", "=", moveId], LINHA_RECEBER_C]], { fields: ["id"], limit: 1 }) : [];
                    if (!deb || deb.length === 0) throw new Error("não encontrei o lançamento a receber da retirada.");
                    const creds = await linhasDeCreditoC(pid);
                    await execute("account.move.line", "reconcile", [[deb[0].id, ...creds.map(c => c.id)]]);
                }
            } catch (e) {
                // desfaz o lançamento para não deixar nada pela metade
                if (paymentId) {
                    try { await execute("account.payment", "action_draft", [[paymentId]]); await execute("account.payment", "unlink", [[paymentId]]); } catch (e2) { /* melhor esforço */ }
                }
                return res.status(500).json({ error: "Não foi possível " + (operation === "add" ? "adicionar" : "retirar") + " o crédito: " + e.message });
            }

            return res.status(200).json({ success: true, partner_id: pid, partner_name: nome, created_partner: criado, credit: await saldoCredito(pid) });
        }

        // AÇÃO: BUSCAR PARCEIROS
        if (action === "search_partners") {
            const query = body.query || "";
            const domain = query ? [["name", "ilike", query]] : [];
            const result = await execute("res.partner", "search_read", [domain], {
                fields: ["id", "name", "email", "phone"],
                limit: 20
            });
            return res.status(200).json({ partners: result || [] });
        }

        // AÇÃO: CRIAR PARCEIRO
        if (action === "create_partner") {
            const { name, email, phone } = body;
            if (!name || !name.trim()) {
                return res.status(400).json({ error: "Nome do parceiro é obrigatório." });
            }

            // Padrão do sistema: nome do cliente sempre em MAIÚSCULO
            const nomeMaiusculo = name.trim().toLocaleUpperCase("pt-BR");
            const newPartnerId = await criarClienteComContaReceber({
                name: nomeMaiusculo,
                email: email ? email.trim() : false,
                phone: phone ? phone.trim() : false,
                customer_rank: 1
            });

            return res.status(200).json({ success: true, id: newPartnerId, name: nomeMaiusculo });
        }

        // AÇÃO: BUSCAR ESTOQUE
        if (action === "get_stock") {
            const query = body.query || "";
            // Somente "Locais internos" (igual ao filtro do Odoo); local opcional (inclui sublocais)
            const locationId = Number(body.location_id) || 0;
            // Somente produtos com "Vendas" marcado e tipo "Mercadorias" (consu; "product" em Odoo mais antigo)
            const domain = [["quantity", ">", 0], ["location_id.usage", "=", "internal"],
                ["product_id.sale_ok", "=", true], ["product_id.type", "in", ["consu", "product"]]];
            if (locationId) domain.push(["location_id", "child_of", locationId]);
            if (query) domain.push(["product_id.name", "ilike", query]);
            // Filtro de categoria (inclui subcategorias, igual às outras telas)
            const categoryId = Number(body.category_id) || 0;
            if (categoryId) domain.push(["product_id.categ_id", "child_of", categoryId]);

            const result = await execute("stock.quant", "search_read", [domain], {
                fields: ["id", "location_id", "product_id", "quantity"],
                limit: 100
            });

            // Categoria, preço de custo e preço de venda de cada produto
            const ids = [...new Set((result || []).map(r => Array.isArray(r.product_id) ? r.product_id[0] : null).filter(Boolean))];
            const info = {};
            if (ids.length > 0) {
                const prods = await execute("product.product", "read", [ids], { fields: ["categ_id", "standard_price", "lst_price"] });
                (prods || []).forEach(p => { info[p.id] = p; });
            }
            (result || []).forEach(r => {
                const p = Array.isArray(r.product_id) ? info[r.product_id[0]] : null;
                r.categ_id = p ? p.categ_id : false;
                r.standard_price = p ? p.standard_price : null;
                r.lst_price = p ? p.lst_price : null;
            });
            return res.status(200).json({ result: result || [] });
        }

        // AÇÃO: PRODUTOS PARA O AJUSTE DE ESTOQUE (Vendas marcado + tipo Mercadorias)
        if (action === "search_stock_products") {
            const query = (body.query || "").trim();
            const domain = [["sale_ok", "=", true], ["type", "in", ["consu", "product"]]];
            if (query) domain.push(["name", "ilike", query]);
            const produtos = await execute("product.product", "search_read", [domain], { fields: ["id", "display_name"], limit: 20 });
            return res.status(200).json({ result: produtos || [] });
        }

        // AÇÃO: QUANTIDADE ATUAL DE PRODUTOS EM UM LOCAL (para mostrar no ajuste)
        if (action === "get_stock_quantities") {
            const locId = Number(body.location_id) || 0;
            const ids = (body.product_ids || []).map(Number).filter(Boolean);
            if (!locId || ids.length === 0) return res.status(200).json({ result: {} });
            const quants = await execute("stock.quant", "search_read", [[["location_id", "=", locId], ["product_id", "in", ids]]], { fields: ["product_id", "quantity"] });
            const mapa = {};
            ids.forEach(i => { mapa[i] = 0; });
            (quants || []).forEach(q => { if (Array.isArray(q.product_id)) mapa[q.product_id[0]] = (mapa[q.product_id[0]] || 0) + q.quantity; });
            return res.status(200).json({ result: mapa });
        }

        // AÇÃO: AJUSTAR ESTOQUE (define a nova quantidade de cada produto em um local)
        if (action === "adjust_stock") {
            const locId = Number(body.location_id) || 0;
            const itens = (body.items || []).filter(i => i && i.product_id && String(i.quantity == null ? "" : i.quantity).trim() !== "" && Number.isFinite(Number(i.quantity)));
            if (!locId) return res.status(400).json({ error: "Escolha o local do estoque." });
            if (itens.length === 0) return res.status(400).json({ error: "Informe a nova quantidade dos produtos." });
            if (itens.some(i => Number(i.quantity) < 0)) return res.status(400).json({ error: "A nova quantidade não pode ser negativa." });

            const ctx = { inventory_mode: true, inventory_name: "Ajuste pelo integrador PC" };
            const resultados = [];
            const erros = [];

            const lerQtd = async (pid) => {
                const qs = await execute("stock.quant", "search_read", [[["location_id", "=", locId], ["product_id", "=", Number(pid)]]], { fields: ["quantity"] });
                return (qs || []).reduce((t, q) => t + q.quantity, 0);
            };

            for (const it of itens) {
                const pid = Number(it.product_id);
                const nova = Number(it.quantity);
                try {
                    const antes = await lerQtd(pid);
                    if (Math.abs(antes - nova) < 0.0005) { resultados.push({ product_id: pid, anterior: antes, nova, alterado: false }); continue; }

                    try {
                        // mesmo caminho da tela de Inventário do Odoo: grava e aplica na hora
                        await execute("stock.quant", "create", [{ product_id: pid, location_id: locId, inventory_quantity_auto_apply: nova }], { context: ctx });
                    } catch (e1) {
                        // plano B: define a quantidade contada e aplica o ajuste
                        const qs = await execute("stock.quant", "search_read", [[["location_id", "=", locId], ["product_id", "=", pid], ["lot_id", "=", false]]], { fields: ["id"], limit: 1 });
                        let qid;
                        if (qs && qs[0]) {
                            qid = qs[0].id;
                            await execute("stock.quant", "write", [[qid], { inventory_quantity: nova }], { context: ctx });
                        } else {
                            qid = await execute("stock.quant", "create", [{ product_id: pid, location_id: locId, inventory_quantity: nova }], { context: ctx });
                        }
                        await execute("stock.quant", "action_apply_inventory", [[qid]], { context: ctx });
                    }

                    const depois = await lerQtd(pid);
                    if (Math.abs(depois - nova) >= 0.0005) {
                        erros.push("O produto " + pid + " ficou com " + depois + " em vez de " + nova + ". Confira no Odoo.");
                    }
                    resultados.push({ product_id: pid, anterior: antes, nova: depois, alterado: true });
                } catch (e) {
                    erros.push("Não foi possível ajustar o produto " + pid + ": " + e.message);
                }
            }
            return res.status(200).json({ success: erros.length === 0, results: resultados, errors: erros });
        }

        // ===== AJUSTE DE ESTOQUE DOS SUPRIMENTOS (sem escolher local) =====
        // Só entram produtos com "Compras" marcado + tipo Mercadorias.
        // O local é descoberto sozinho: onde o suprimento já tem estoque; se não tiver, o estoque principal do armazém.
        // Suprimento = Compras marcado + Mercadorias + categoria MATÉRIA PRIMA (mesma regra da lista de Suprimentos)
        const dominioSuprimentoProduto = () => [["purchase_ok", "=", true], ["type", "in", ["consu", "product"]], "|", ["categ_id.complete_name", "ilike", "MATÉRIA PRIMA"], ["categ_id.complete_name", "ilike", "MATERIA PRIMA"]];

        const locaisInternosDosSuprimentos = async (ids) => {
            const quants = await execute("stock.quant", "search_read", [[["product_id", "in", ids], ["location_id.usage", "=", "internal"]]], { fields: ["product_id", "location_id", "quantity"] });
            const porProduto = {};
            (quants || []).forEach(q => {
                const pid = Array.isArray(q.product_id) ? q.product_id[0] : q.product_id;
                const lid = Array.isArray(q.location_id) ? q.location_id[0] : q.location_id;
                porProduto[pid] = porProduto[pid] || {};
                porProduto[pid][lid] = (porProduto[pid][lid] || 0) + q.quantity;
            });
            return porProduto;
        };

        if (action === "search_supply_products") {
            const query = (body.query || "").trim();
            const domain = dominioSuprimentoProduto();
            if (query) domain.push(["name", "ilike", query]);
            const produtos = await execute("product.product", "search_read", [domain], { fields: ["id", "display_name", "uom_id"], limit: 20 });
            return res.status(200).json({ result: produtos || [] });
        }

        if (action === "get_supply_quantities") {
            const ids = (body.product_ids || []).map(Number).filter(Boolean);
            if (ids.length === 0) return res.status(200).json({ result: {} });
            const porProduto = await locaisInternosDosSuprimentos(ids);
            const mapa = {};
            ids.forEach(i => { mapa[i] = Object.values(porProduto[i] || {}).reduce((t, v) => t + v, 0); });
            return res.status(200).json({ result: mapa });
        }

        if (action === "adjust_supply_stock") {
            const itens = (body.items || []).filter(i => i && i.product_id && String(i.quantity == null ? "" : i.quantity).trim() !== "" && Number.isFinite(Number(i.quantity)));
            if (itens.length === 0) return res.status(400).json({ error: "Informe a nova quantidade dos produtos." });
            if (itens.some(i => Number(i.quantity) < 0)) return res.status(400).json({ error: "A nova quantidade não pode ser negativa." });

            const ids = itens.map(i => Number(i.product_id));
            // garante que só suprimentos (Compras + Mercadorias) sejam ajustados por esta ação
            const validos = await execute("product.product", "search_read", [[["id", "in", ids], ...dominioSuprimentoProduto()]], { fields: ["id", "display_name"] });
            const nomes = {};
            (validos || []).forEach(p => { nomes[p.id] = p.display_name; });

            const porProduto = await locaisInternosDosSuprimentos(ids);
            let localPadrao = null;
            const obterLocalPadrao = async () => {
                if (localPadrao) return localPadrao;
                const wh = await execute("stock.warehouse", "search_read", [[]], { fields: ["lot_stock_id"], limit: 1 });
                localPadrao = wh && wh[0] && Array.isArray(wh[0].lot_stock_id) ? wh[0].lot_stock_id[0] : 0;
                return localPadrao;
            };

            const ctx = { inventory_mode: true, inventory_name: "Ajuste de suprimentos pelo integrador PC" };
            const resultados = [];
            const erros = [];

            for (const it of itens) {
                const pid = Number(it.product_id);
                const nova = Number(it.quantity);
                const nome = nomes[pid] || ("produto " + pid);
                try {
                    if (!nomes[pid]) { erros.push(nome + ": não é um suprimento (Compras + Mercadorias + categoria MATÉRIA PRIMA)."); continue; }

                    const locais = porProduto[pid] || {};
                    const idsLocais = Object.keys(locais).map(Number);
                    let locId;
                    if (idsLocais.length > 1) {
                        erros.push(nome + ": tem estoque em mais de um local. Ajuste pelo Odoo ou pela tela de Estoque.");
                        continue;
                    }
                    locId = idsLocais.length === 1 ? idsLocais[0] : await obterLocalPadrao();
                    if (!locId) { erros.push(nome + ": não foi possível descobrir o local do estoque."); continue; }

                    const antes = locais[locId] || 0;
                    if (Math.abs(antes - nova) < 0.0005) { resultados.push({ product_id: pid, anterior: antes, nova, alterado: false }); continue; }

                    try {
                        await execute("stock.quant", "create", [{ product_id: pid, location_id: locId, inventory_quantity_auto_apply: nova }], { context: ctx });
                    } catch (e1) {
                        const qs = await execute("stock.quant", "search_read", [[["location_id", "=", locId], ["product_id", "=", pid], ["lot_id", "=", false]]], { fields: ["id"], limit: 1 });
                        let qid;
                        if (qs && qs[0]) {
                            qid = qs[0].id;
                            await execute("stock.quant", "write", [[qid], { inventory_quantity: nova }], { context: ctx });
                        } else {
                            qid = await execute("stock.quant", "create", [{ product_id: pid, location_id: locId, inventory_quantity: nova }], { context: ctx });
                        }
                        await execute("stock.quant", "action_apply_inventory", [[qid]], { context: ctx });
                    }

                    const qsDepois = await execute("stock.quant", "search_read", [[["location_id", "=", locId], ["product_id", "=", pid]]], { fields: ["quantity"] });
                    const depois = (qsDepois || []).reduce((t, q) => t + q.quantity, 0);
                    if (Math.abs(depois - nova) >= 0.0005) {
                        erros.push(nome + " ficou com " + depois + " em vez de " + nova + ". Confira no Odoo.");
                    }
                    resultados.push({ product_id: pid, anterior: antes, nova: depois, alterado: true });
                } catch (e) {
                    erros.push("Não foi possível ajustar " + nome + ": " + e.message);
                }
            }
            return res.status(200).json({ success: erros.length === 0, results: resultados, errors: erros });
        }

        // AÇÃO: BUSCAR PEDIDOS DE VENDAS
        if (action === "get_sales") {
            const query = body.query || "";
            const domain = [];
            if (query) {
                domain.push('|', ['name', 'ilike', query], ['partner_id.name', 'ilike', query]);
            }
            // Filtros: local/armazém e status (Orçamento = draft+sent, Confirmado = sale+done, Cancelado = cancel)
            // aceita vários locais (warehouse_ids) e, por compatibilidade, um só (warehouse_id)
            const warehouseIds = (Array.isArray(body.warehouse_ids) ? body.warehouse_ids : (body.warehouse_id ? [body.warehouse_id] : []))
                .map(w => parseInt(w, 10)).filter(Boolean);
            if (warehouseIds.length > 0) {
                domain.push(['warehouse_id', 'in', warehouseIds]);
            }
            // período da "Data do pedido" (já em UTC, vindo do painel)
            if (body.date_from) domain.push(['date_order', '>=', body.date_from]);
            if (body.date_to) domain.push(['date_order', '<=', body.date_to]);
            // Orçamento = draft+sent, Confirmado = sale+done ainda NÃO pago, Pago = sale+done com fatura(s) paga(s), Cancelado = cancel
            const statusGroups = { draft: ['draft', 'sent'], sale: ['sale', 'done'], paid: ['sale', 'done'], partial: ['sale', 'done'], cancel: ['cancel'] };
            // aceita vários status (order_statuses) e, por compatibilidade, um só (order_status)
            const statusSel = (Array.isArray(body.order_statuses) ? body.order_statuses : (body.order_status ? [body.order_status] : []))
                .filter(s => statusGroups[s]);
            if (statusSel.length > 0) {
                const estados = [...new Set(statusSel.flatMap(s => statusGroups[s]))];
                domain.push(['state', 'in', estados]);
            }
            // Filtros de pagamento (Pago / Parcial / Confirmado não pago) dependem das faturas de cada pedido.
            // Antes: pré-buscava só as 1.000 faturas mais recentes (pedidos antigos sumiam e o período era ignorado).
            // Agora: busca os pedidos já com período, local e nome aplicados e calcula o pagamento de cada um aqui.
            const filtraPorPagamento = statusSel.some(s => s === 'paid' || s === 'sale' || s === 'partial');
            const LIMITE_LISTA = 100;
            const LIMITE_BUSCA = filtraPorPagamento ? 1000 : LIMITE_LISTA;

            const orders = await execute("sale.order", "search_read", [domain], {
                fields: ["id", "name", "partner_id", "amount_total", "state", "invoice_status", "invoice_ids", "warehouse_id", "date_order", "note"],
                order: "id desc",
                limit: LIMITE_BUSCA
            });

            // Busca em lote o status de pagamento das faturas ligadas a cada pedido
            const allInvoiceIds = [];
            (orders || []).forEach(o => (o.invoice_ids || []).forEach(id => allInvoiceIds.push(id)));
            const orderIds = (orders || []).map(o => o.id);

            // Produtos e quantidades (telinha da coluna QUANTIDADE): só enfeite, então uma falha aqui não derruba a lista
            const buscarLinhas = ids => ids.length > 0
                ? execute("sale.order.line", "search_read", [[["order_id", "in", ids], ["display_type", "=", false]]], {
                    fields: ["order_id", "product_id", "product_uom_qty"]
                }).catch(() => [])
                : Promise.resolve([]);

            // Faturas: SEM engolir erro (antes, uma falha momentânea virava "tudo não faturado" e a lista saía errada).
            // Sem filtro de pagamento a lista é pequena e as linhas vêm junto; com filtro, só as dos pedidos que sobrarem.
            const [invoices, linhasJuntas] = await Promise.all([
                allInvoiceIds.length > 0
                    ? execute("account.move", "search_read", [[["id", "in", allInvoiceIds]]], {
                        fields: ["id", "payment_state", "state", "invoice_date_due", "amount_total", "amount_residual"]
                    })
                    : Promise.resolve([]),
                filtraPorPagamento ? Promise.resolve(null) : buscarLinhas(orderIds)
            ]);

            let invoiceMap = {};
            (invoices || []).forEach(inv => { invoiceMap[inv.id] = inv; });

            // Pagamentos de cada fatura (coluna "Sobre dias"): data e quanto cada pagamento abateu DESTA fatura.
            // Só contam pagamentos em vigor (account.payment lançado); pagamento estornado/cancelado não aparece.
            // Enfeite: se falhar, a lista sai igual, só sem as datas.
            const pagamentosPorFatura = {};
            try {
                const idsComPg = (invoices || []).filter(i => i.state !== "cancel" && ["paid", "in_payment", "partial"].includes(i.payment_state)).map(i => i.id);
                if (idsComPg.length > 0) {
                    const linhasR = (await execute("account.move.line", "search_read", [[["move_id", "in", idsComPg], ["account_id.account_type", "=", "asset_receivable"]]], { fields: ["id", "move_id"] })) || [];
                    const faturaDaLinha = {};
                    linhasR.forEach(l => { faturaDaLinha[l.id] = l.move_id[0]; });
                    const idsL = Object.keys(faturaDaLinha).map(Number);
                    const parciais = idsL.length
                        ? (await execute("account.partial.reconcile", "search_read", [["|", ["debit_move_id", "in", idsL], ["credit_move_id", "in", idsL]]], { fields: ["debit_move_id", "credit_move_id", "amount"] })) || []
                        : [];
                    const contraDe = pa => (faturaDaLinha[pa.debit_move_id[0]] ? pa.credit_move_id[0] : pa.debit_move_id[0]);
                    const linhasContra = parciais.length ? (await execute("account.move.line", "read", [[...new Set(parciais.map(contraDe))]], { fields: ["id", "move_id"] })) || [] : [];
                    const moveDaContra = {};
                    linhasContra.forEach(l => { moveDaContra[l.id] = l.move_id[0]; });
                    const movesContra = [...new Set(Object.values(moveDaContra))];
                    const pgs = movesContra.length
                        ? (await execute("account.payment", "search_read", [[["move_id", "in", movesContra], ["state", "in", ["posted", "paid", "in_process"]]]], { fields: ["move_id", "date"] })) || []
                        : [];
                    const dataDoMove = {};
                    pgs.forEach(pg => { dataDoMove[Array.isArray(pg.move_id) ? pg.move_id[0] : pg.move_id] = String(pg.date); });
                    const acum = {};   // fatura -> move do pagamento -> valor
                    parciais.forEach(pa => {
                        const fid = faturaDaLinha[pa.debit_move_id[0]] || faturaDaLinha[pa.credit_move_id[0]];
                        const mid = moveDaContra[contraDe(pa)];
                        if (!fid || !mid || !dataDoMove[mid]) return;
                        const a = (acum[fid] = acum[fid] || {});
                        a[mid] = (a[mid] || 0) + Number(pa.amount);
                    });
                    Object.keys(acum).forEach(fid => {
                        pagamentosPorFatura[fid] = Object.keys(acum[fid]).map(mid => ({ date: dataDoMove[mid], valor: Math.round(acum[fid][mid] * 100) / 100 }));
                    });
                }
            } catch (e) { /* sem as datas de pagamento */ }

            const filtrados = (orders || []).map(o => {
                const invs = (o.invoice_ids || []).map(id => invoiceMap[id]).filter(Boolean);
                // fatura cancelada não conta para o pagamento (antes um pedido com uma fatura cancelada e outra paga aparecia como "não pago")
                const vivas = invs.filter(i => i.state !== 'cancel');
                let paymentSummary = "nao_faturado";
                if (vivas.length > 0) {
                    const allPaid = vivas.every(i => i.payment_state === 'paid' || i.payment_state === 'in_payment');
                    const temParcial = vivas.some(i => i.payment_state === 'partial');
                    paymentSummary = allPaid ? "pago" : (temParcial ? "parcial" : "nao_pago");
                }
                // Vencimento = data de vencimento da fatura (ignora canceladas): a mais próxima entre as não pagas;
                // se todas estiverem pagas, a mais recente
                const ativas = vivas.filter(i => i.invoice_date_due);
                const abertas = ativas.filter(i => !(i.payment_state === 'paid' || i.payment_state === 'in_payment'));
                let dueDate = null;
                if (abertas.length > 0) dueDate = abertas.map(i => i.invoice_date_due).sort()[0];
                else if (ativas.length > 0) dueDate = ativas.map(i => i.invoice_date_due).sort().pop();
                // Pagamento parcial: quanto ainda falta pagar (só vem preenchido quando já houve pagamento e ainda há saldo)
                const faturado = vivas.reduce((s, i) => s + (Number(i.amount_total) || 0), 0);
                const emAberto = vivas.reduce((s, i) => s + Math.max(0, Number(i.amount_residual) || 0), 0);
                const falta = Math.round(emAberto * 100) / 100;
                const openAmount = (falta > 0.004 && falta < faturado - 0.004) ? falta : null;
                // Faturas ativas do pedido (a seleção em lote da tela usa para pagar e para saber o que pular)
                const invsAtivas = vivas.map(i => ({
                    id: i.id, state: i.state, payment_state: i.payment_state,
                    total: Number(i.amount_total) || 0, residual: Number(i.amount_residual) || 0
                }));
                // observações em texto simples (o Odoo guarda em HTML) para o caderninho da lista
                const pagamentos = vivas.flatMap(i => pagamentosPorFatura[i.id] || []).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
                const paidDate = paymentSummary === "pago" && pagamentos.length ? pagamentos[pagamentos.length - 1].date : null;
                return { ...o, note: undefined, obs: observacaoParaTexto(o.note), paid_date: paidDate, payments: pagamentos, payment_summary: paymentSummary, due_date: dueDate, open_amount: openAmount, invs: invsAtivas, items: [] };
            }).filter(o => {
                if (statusSel.length === 0) return true;
                // o pedido entra se casar com QUALQUER um dos status escolhidos
                return statusSel.some(s => {
                    if (s === 'draft') return o.state === 'draft' || o.state === 'sent';
                    if (s === 'cancel') return o.state === 'cancel';
                    const confirmado = o.state === 'sale' || o.state === 'done';
                    if (s === 'paid') return confirmado && o.payment_summary === 'pago';
                    if (s === 'partial') return confirmado && o.payment_summary === 'parcial';
                    if (s === 'sale') return confirmado && o.payment_summary !== 'pago' && o.payment_summary !== 'parcial';
                    return false;
                });
            });

            // avisa o painel quando há mais pedidos do que os mostrados (antes cortava em silêncio)
            const truncated = (orders || []).length >= LIMITE_BUSCA || filtrados.length > LIMITE_LISTA;
            const result = filtrados.slice(0, LIMITE_LISTA);

            const linhas = linhasJuntas || await buscarLinhas(result.map(o => o.id));
            const itensPorPedido = {};
            (linhas || []).forEach(l => {
                const oid = Array.isArray(l.order_id) ? l.order_id[0] : l.order_id;
                if (!itensPorPedido[oid]) itensPorPedido[oid] = [];
                itensPorPedido[oid].push({ name: Array.isArray(l.product_id) ? l.product_id[1] : "-", qty: l.product_uom_qty });
            });
            result.forEach(o => { o.items = itensPorPedido[o.id] || []; });

            return res.status(200).json({ result, truncated });
        }

        // AÇÃO: DETALHES DE UM PEDIDO DE VENDA
        if (action === "get_sale_detail") {
            const { order_id } = body;
            const oid = Number(order_id);

            // Tudo que não depende do resultado do pedido já sai em paralelo.
            // Listas de apoio vêm do cache; a lista de parceiros foi removida (o site não a usa aqui).
            // (a lista com TODOS os produtos vendáveis não vem mais aqui: o painel já a substitui pelos produtos do armazém
            //  escolhido, via get_warehouse_products, e as linhas do pedido trazem o próprio produto)
            const [orders, lines, paymentTerms, warehouses] = await Promise.all([
                execute("sale.order", "search_read", [[["id", "=", oid]]], {
                    fields: ["id", "name", "partner_id", "payment_term_id", "order_line", "state", "amount_total", "warehouse_id", "invoice_ids", "invoice_status", "validity_date", "date_order", "note"]
                }),
                execute("sale.order.line", "search_read", [[["order_id", "=", oid], ["display_type", "=", false]]], {
                    fields: ["id", "product_id", "product_uom_qty", "price_unit", "discount", "price_subtotal"]
                }),
                lookups.paymentTerms().catch(() => []),
                lookups.warehouses().catch(() => [])
            ]);
            if (!orders || orders.length === 0) return res.status(404).json({ error: "Pedido de venda não encontrado." });

            const order = orders[0];
            order.note = observacaoParaTexto(order.note); // observações como texto simples para a caixinha da tela
            // Falhas NÃO são engolidas: antes, um erro momentâneo nos itens virava lista vazia e a venda abria sem itens.
            let linhasPedido = lines || [];
            if (linhasPedido.length === 0 && Array.isArray(order.order_line) && order.order_line.length > 0) {
                linhasPedido = (await execute("sale.order.line", "search_read", [[["order_id", "=", oid], ["display_type", "=", false]]], {
                    fields: ["id", "product_id", "product_uom_qty", "price_unit", "discount", "price_subtotal"]
                })) || [];
                if (linhasPedido.length === 0) return res.status(502).json({ error: "Não consegui carregar os itens da venda. Tente abrir novamente." });
            }
            // Pedido confirmado com fatura provisória: confere se ela acompanha o pedido (desconto, preço, quantidade, produtos)
            // antes de mostrar os totais. Só escreve quando há diferença; falha aqui não impede de abrir o pedido.
            if ((order.state === "sale" || order.state === "done") && Array.isArray(order.invoice_ids) && order.invoice_ids.length > 0) {
                try { await sincronizarFaturaProvisoriaComPedido(oid); } catch (e) { console.error("sync fatura (detalhe)", oid, e.message); }
            }
            const invoices = (order.invoice_ids && order.invoice_ids.length > 0)
                ? await execute("account.move", "search_read", [[["id", "in", order.invoice_ids]]], { fields: ["id", "name", "state", "payment_state", "amount_total", "amount_residual", "invoice_date_due"] })
                : [];

            return res.status(200).json({ order, lines: linhasPedido, payment_terms: paymentTerms || [], products: [], warehouses: warehouses || [], invoices: invoices || [] });
        }

        // AÇÃO: BUSCAR LOCAIS DE ESTOQUE INTERNOS (PARA TRANSFERÊNCIAS)
        if (action === "get_locations") {
            const locations = await lookups.locations();
            return res.status(200).json({ result: (locations || []).slice().sort((a, b) => (a.complete_name || "").localeCompare(b.complete_name || "", "pt-BR")) });
        }

        // AÇÃO: PRODUTOS COM ESTOQUE EM UM LOCAL DE ORIGEM (para as linhas da transferência)
        if (action === "get_location_products") {
            const locId = Number(body.location_id) || 0;
            if (!locId) return res.status(400).json({ error: "Local de origem é obrigatório." });

            // estoque físico do local escolhido (e sublocais), somado por produto
            const qtyByProduct = await estoquePorProduto(locId);
            const ids = Object.keys(qtyByProduct).map(Number);
            if (ids.length === 0) return res.status(200).json({ products: [] });

            // sem ordenar por display_name aqui (campo calculado, o Odoo rejeita); a ordem é feita no servidor
            const products = await execute("product.product", "search_read", [[["id", "in", ids], ["sale_ok", "=", true], ["type", "in", ["consu", "product"]]]], {
                fields: ["id", "display_name", "uom_id"]
            });
            const list = (products || [])
                .map(pr => ({ ...pr, stock_qty: qtyByProduct[pr.id] }))
                .sort((a, b) => (a.display_name || "").localeCompare(b.display_name || "", "pt-BR"));
            return res.status(200).json({ products: list });
        }

        // AÇÃO: DADOS PARA A TRANSFERÊNCIA ENTRE CONTAS (contas de caixa/banco + diário "Transferências")
        if (action === "get_account_transfer_setup") {
            const accounts = await getCashBankAccounts();
            const journal = await getTransferJournal();
            const saldos = await getSaldosContas(accounts.map(a => a.id));
            return res.status(200).json({
                accounts: accounts.map(a => ({ id: a.id, code: a.code || "", name: a.name || "", balance: saldos[a.id] || 0 })),
                journal: journal ? { id: journal.id, name: journal.name } : null
            });
        }

        // AÇÃO: LANÇAR TRANSFERÊNCIA ENTRE CONTAS (lançamento de diário no diário "Transferências")
        if (action === "create_account_transfer") {
            const fromId = Number(body.from_account_id) || 0;
            const toId = Number(body.to_account_id) || 0;
            const amount = Math.round(Number(body.amount) * 100) / 100;

            if (!fromId || !toId) return res.status(400).json({ error: "Selecione a conta de origem e a conta de destino." });
            if (fromId === toId) return res.status(400).json({ error: "A conta de origem e a de destino devem ser diferentes." });
            if (!(amount > 0)) return res.status(400).json({ error: "Informe um valor maior que zero." });

            // só aceita contas de caixa/banco
            const allowed = (await getCashBankAccounts()).map(a => a.id);
            if (!allowed.includes(fromId) || !allowed.includes(toId)) {
                return res.status(400).json({ error: "Conta inválida para transferência." });
            }

            const journal = await getTransferJournal();
            if (!journal) return res.status(400).json({ error: 'Diário "Transferências" não encontrado no Odoo.' });

            // não permite transferir mais do que a conta de origem tem
            const saldoOrigem = (await getSaldosContas([fromId]))[fromId] || 0;
            if (amount > Math.round(saldoOrigem * 100) / 100 + 0.004) {
                return res.status(400).json({ error: "Saldo insuficiente na conta de origem. Saldo atual: R$ " + saldoOrigem.toFixed(2).replace(".", ",") + "." });
            }

            // "Data da transferência" escolhida pelo usuário (se vier inválida, usa a data de hoje do servidor)
            let entryDate = new Date().toISOString().slice(0, 10);
            if (/^\d{4}-\d{2}-\d{2}$/.test(body.date || "") && !isNaN(new Date(body.date + "T00:00:00Z"))) {
                entryDate = body.date;
            }

            // 1ª linha: conta que RECEBE (débito); 2ª linha: conta de ONDE SAI (crédito)
            const moveId = await execute("account.move", "create", [{
                move_type: "entry",
                journal_id: journal.id,
                date: entryDate,
                // campo "Referência" do lançamento (aparece também no Extrato de Movimentações)
                ref: "TRANSFERENCIA ENTRE CONTAS",
                line_ids: [
                    [0, 0, { account_id: toId, debit: amount, credit: 0 }],
                    [0, 0, { account_id: fromId, debit: 0, credit: amount }]
                ]
            }]);

            try {
                await execute("account.move", "action_post", [[moveId]]);
            } catch (e) {
                // não deixa um lançamento provisório órfão no Odoo
                await execute("account.move", "unlink", [[moveId]]).catch(() => {});
                throw e;
            }

            const moves = await execute("account.move", "read", [[moveId]], { fields: ["name"] }).catch(() => []);
            return res.status(200).json({ success: true, id: moveId, name: (moves && moves[0] && moves[0].name) || "" });
        }

        // AÇÃO: CONTAS PARA AJUSTE DE SALDO (somente "Banco e caixa" e ativas)
        if (action === "get_balance_adjust_setup") {
            const accounts = await getActiveCashBankAccounts();
            return res.status(200).json({ accounts: accounts.map(a => ({ id: a.id, code: a.code || "", name: a.name || "" })) });
        }

        // AÇÃO: AJUSTAR SALDO DE UMA CONTA (lançamento de diário no diário "Operações diversas")
        if (action === "create_balance_adjustment") {
            const accountId = Number(body.account_id) || 0;
            const operation = body.operation;
            const amount = Math.round(Number(body.amount) * 100) / 100;
            if (!accountId) return res.status(400).json({ error: "Selecione a conta." });
            if (operation !== "in" && operation !== "out") return res.status(400).json({ error: "Escolha Entrada ou Saída." });
            if (!(amount > 0)) return res.status(400).json({ error: "Informe um valor maior que zero." });

            const conta = (await getActiveCashBankAccounts()).find(a => a.id === accountId);
            if (!conta) return res.status(400).json({ error: "Conta inválida: só contas do tipo Banco e caixa que estejam ativas." });

            // diário "Operações diversas" (MISC)
            const diarios = await execute("account.journal", "search_read", [[["type", "=", "general"]]], { fields: ["id", "name", "code"], limit: 20 });
            const diario = (diarios || []).find(j => j.code === "MISC") || (diarios || []).find(j => /opera[cç][oõ]es diversas/i.test(j.name || "")) || (diarios || [])[0];
            if (!diario) return res.status(400).json({ error: 'Diário "Operações diversas" não encontrado no Odoo.' });

            // contrapartida: Entrada de saldo = 999001 "Ganho de diferença de caixa"; Saída de saldo = 999002 "Perda de diferença de caixa".
            // Procura pelo CÓDIGO: o nome é traduzido e muda conforme o idioma do usuário da API.
            const CODIGO_CONTRAPARTIDA = operation === "in" ? "999001" : "999002";
            const NOME_CONTRAPARTIDA = operation === "in" ? "Ganho de diferença de caixa" : "Perda de diferença de caixa";
            const contra = await execute("account.account", "search_read", [[["code", "=", CODIGO_CONTRAPARTIDA]]], { fields: ["id", "code", "name"], limit: 1 }).catch(() => []);
            if (!contra || contra.length === 0) return res.status(400).json({ error: 'Conta de contrapartida ' + CODIGO_CONTRAPARTIDA + ' (' + NOME_CONTRAPARTIDA + ') não encontrada no plano de contas.' });

            // data do painel (fuso do usuário); se fugir de ±1 dia do servidor, usa a do servidor
            const serverToday = new Date().toISOString().slice(0, 10);
            let entryDate = serverToday;
            if (/^\d{4}-\d{2}-\d{2}$/.test(body.date || "")) {
                const diffDays = Math.abs(new Date(body.date + "T00:00:00Z") - new Date(serverToday + "T00:00:00Z")) / 86400000;
                if (diffDays <= 1) entryDate = body.date;
            }

            const referencia = "AJUSTE DE SALDO - " + String(conta.name || "").toUpperCase();
            const entrada = operation === "in";
            const moveId = await execute("account.move", "create", [{
                move_type: "entry",
                journal_id: diario.id,
                date: entryDate,
                ref: referencia,
                line_ids: [
                    [0, 0, { account_id: accountId, name: referencia, debit: entrada ? amount : 0, credit: entrada ? 0 : amount }],
                    [0, 0, { account_id: contra[0].id, name: referencia, debit: entrada ? 0 : amount, credit: entrada ? amount : 0 }]
                ]
            }]);
            try {
                await execute("account.move", "action_post", [[moveId]]);
            } catch (e) {
                await execute("account.move", "unlink", [[moveId]]).catch(() => {});
                throw e;
            }
            const mv = await execute("account.move", "read", [[moveId]], { fields: ["name"] }).catch(() => []);
            return res.status(200).json({ success: true, id: moveId, name: (mv && mv[0] && mv[0].name) || "", reference: referencia });
        }

        // AÇÃO: BUSCAR TRANSFERÊNCIAS INTERNAS
        if (action === "get_transfers") {
            const query = body.query || "";
            const domain = [["picking_type_id.code", "=", "internal"]];
            if (query) domain.push(["name", "ilike", query]);
            // filtros: origem, destino (incluem sublocais) e período da data efetiva (já em UTC, vindo do painel)
            if (Number(body.origin_id)) domain.push(["location_id", "child_of", Number(body.origin_id)]);
            if (Number(body.dest_id)) domain.push(["location_dest_id", "child_of", Number(body.dest_id)]);
            if (body.date_from) domain.push(["date_done", ">=", body.date_from]);
            if (body.date_to) domain.push(["date_done", "<=", body.date_to]);

            const result = await execute("stock.picking", "search_read", [domain], {
                fields: ["id", "name", "location_id", "location_dest_id", "state", "date_done"],
                order: "id desc",
                limit: 100
            });
            return res.status(200).json({ result: result || [] });
        }

        // AÇÃO: DETALHES DE UMA TRANSFERÊNCIA
        if (action === "get_transfer_detail") {
            const { order_id } = body;
            const [pickings, moves, locations, products] = await Promise.all([
                execute("stock.picking", "search_read", [[["id", "=", order_id]]], {
                    fields: ["id", "name", "location_id", "location_dest_id", "state", "picking_type_id"]
                }),
                execute("stock.move", "search_read", [[["picking_id", "=", order_id]]], {
                    fields: ["id", "product_id", "product_uom_qty"]
                }),
                lookups.locations(),
                lookups.transferProducts()
            ]);
            if (!pickings || pickings.length === 0) return res.status(404).json({ error: "Transferência não encontrada." });

            const picking = pickings[0];
            return res.status(200).json({ order: picking, lines: moves || [], locations: locations || [], products: products || [] });
        }

        // AÇÃO: CRIAR NOVA TRANSFERÊNCIA INTERNA
        if (action === "create_transfer") {
            const defaultType = await resolveInternalPickingType(null);
            if (!defaultType) {
                return res.status(400).json({ error: "Nenhum tipo de operação de Transferência Interna encontrado no Odoo." });
            }

            const newPickingId = await execute("stock.picking", "create", [{
                picking_type_id: defaultType.id,
                location_id: Array.isArray(defaultType.default_location_src_id) ? defaultType.default_location_src_id[0] : false,
                location_dest_id: Array.isArray(defaultType.default_location_dest_id) ? defaultType.default_location_dest_id[0] : false
            }]);

            return res.status(200).json({ success: true, id: newPickingId });
        }

        // AÇÃO: EXCLUIR TRANSFERÊNCIA (APENAS PERMITIDO EM RASCUNHO PELO PRÓPRIO ODOO)
        if (action === "delete_transfer") {
            const { order_id } = body;
            if (!order_id) return res.status(400).json({ error: "ID da transferência é obrigatório." });
            await execute("stock.picking", "unlink", [[Number(order_id)]]);
            return res.status(200).json({ success: true });
        }

        // AÇÃO: ATUALIZAR LOCAIS/ITENS DA TRANSFERÊNCIA E, OPCIONALMENTE, VALIDAR
        if (action === "update_transfer") {
            const { order_id, location_id, location_dest_id, lines, validate } = body;
            if (!order_id) return res.status(400).json({ error: "ID da transferência é obrigatório." });
            if (location_id && location_dest_id && Number(location_id) === Number(location_dest_id)) {
                return res.status(400).json({ error: "Origem e destino não podem ser o mesmo local." });
            }

            const writeData = {};
            if (location_id) writeData.location_id = Number(location_id);
            if (location_dest_id) writeData.location_dest_id = Number(location_dest_id);

            if (location_id) {
                const matchedType = await resolveInternalPickingType(location_id);
                if (matchedType) writeData.picking_type_id = matchedType.id;
            }

            const moveLocUpdate = {};
            if (writeData.location_id) moveLocUpdate.location_id = writeData.location_id;
            if (writeData.location_dest_id) moveLocUpdate.location_dest_id = writeData.location_dest_id;

            // Itens: atualizar/criar tudo na mesma escrita do picking
            for (const l of (lines || [])) {
                if (l.product_id && !(Number(l.qty) > 0)) {
                    return res.status(400).json({ error: "A demanda de cada item deve ser maior que zero." });
                }
            }

            const moveCommands = [];
            for (const l of (lines || [])) {
                if (l.id && !l.product_id) {
                    if (Object.keys(moveLocUpdate).length > 0) moveCommands.push([1, Number(l.id), { ...moveLocUpdate }]);
                    continue;
                }
                if (!l.product_id) continue;

                if (l.id) {
                    moveCommands.push([1, Number(l.id), await onlyExistingFields("stock.move", {
                        product_id: Number(l.product_id),
                        product_uom_qty: Number(l.qty),
                        ...moveLocUpdate
                    })]);
                } else {
                    // OBS: stock.move não tem o campo "name" no Odoo 18 (causava "Invalid field 'name' in 'stock.move'")
                    const newMove = {
                        product_id: Number(l.product_id),
                        product_uom_qty: Number(l.qty),
                        location_id: writeData.location_id || (location_id ? Number(location_id) : undefined),
                        location_dest_id: writeData.location_dest_id || (location_dest_id ? Number(location_dest_id) : undefined)
                    };
                    // a unidade de medida (product_uom) o Odoo define sozinho a partir do produto
                    moveCommands.push([0, 0, await onlyExistingFields("stock.move", newMove)]);
                }
            }
            if (moveCommands.length > 0) writeData.move_ids = moveCommands;

            if (Object.keys(writeData).length > 0) {
                await execute("stock.picking", "write", [[Number(order_id)], writeData]);
            }

            if (validate) {
                const atual = await execute("stock.picking", "read", [[Number(order_id)]], { fields: ["location_id", "location_dest_id"] });
                const o = atual && atual[0] && Array.isArray(atual[0].location_id) ? atual[0].location_id[0] : null;
                const d = atual && atual[0] && Array.isArray(atual[0].location_dest_id) ? atual[0].location_dest_id[0] : null;
                if (!o || !d) return res.status(400).json({ error: "Escolha o local de origem e o de destino antes de validar." });
                if (o === d) return res.status(400).json({ error: "O local de origem e o de destino devem ser diferentes." });
                const mvs = await execute("stock.move", "search_read", [[["picking_id", "=", Number(order_id)]]], { fields: ["id"] });
                if (!mvs || mvs.length === 0) return res.status(400).json({ error: "Adicione ao menos um item à transferência antes de validar." });
                try {
                    await validarPickingComAssistentes(order_id);
                } catch (e) {
                    return res.status(400).json({ error: "Não foi possível validar a transferência: " + e.message });
                }
            }

            return res.status(200).json({ success: true });
        }

        // AÇÃO: CATEGORIAS DA TELA DE PRODUTOS (só as que têm produtos "Mercadorias" + "Vendas")
        // AÇÃO: TODAS AS CATEGORIAS DE PRODUTO (para trocar a categoria no pop-up de edição)
        if (action === "get_all_product_categories") {
            const allCats = await cached("all_product_categories", TTL_LONG, () =>
                execute("product.category", "search_read", [[]], { fields: ["id", "complete_name"], limit: 500 })
            );
            const list = (allCats || [])
                .map(c => ({ id: c.id, name: c.complete_name }))
                .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
            return res.status(200).json({ result: list });
        }

        if (action === "get_product_categories") {
            const cats = await cached("product_categories", TTL_PRODUCTS, async () => {
                try {
                    const groups = await execute("product.template", "read_group", [PRODUCT_BASE_DOMAIN], {
                        groupby: ["categ_id"],
                        fields: ["categ_id"],
                        lazy: false
                    });
                    return (groups || [])
                        .filter(g => Array.isArray(g.categ_id))
                        .map(g => ({ id: g.categ_id[0], name: g.categ_id[1], count: g.__count ?? g.categ_id_count ?? 0 }));
                } catch (e) {
                    // reserva: lê só a categoria de cada produto e conta aqui mesmo
                    const rows = await execute("product.template", "search_read", [PRODUCT_BASE_DOMAIN], { fields: ["categ_id"] });
                    const map = {};
                    (rows || []).forEach(r => {
                        if (!Array.isArray(r.categ_id)) return;
                        const k = r.categ_id[0];
                        map[k] = map[k] || { id: k, name: r.categ_id[1], count: 0 };
                        map[k].count++;
                    });
                    return Object.values(map);
                }
            });
            cats.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
            return res.status(200).json({ result: cats });
        }

        // AÇÃO: SUPRIMENTOS (tela "Suprimentos": só produtos da categoria "MATÉRIA PRIMA", com ou sem "Vendas" marcado)
        // Devolve nome, código de barras, custo, estoque em mãos e a unidade de medida de cada produto.
        // A edição (nome e custo) usa a ação "update_product".
        const SUPPLIES_DOMAIN = () => ["|", ["categ_id.complete_name", "ilike", "MATÉRIA PRIMA"], ["categ_id.complete_name", "ilike", "MATERIA PRIMA"]];

        // AÇÃO: UNIDADES USADAS PELOS SUPRIMENTOS (alimenta a lista suspensa de unidade)
        if (action === "get_supply_units") {
            const units = await cached("supply_units", TTL_PRODUCTS, async () => {
                const rows = await execute("product.template", "search_read", [SUPPLIES_DOMAIN()], { fields: ["uom_id"], limit: 500 });
                const map = {};
                (rows || []).forEach(r => { if (Array.isArray(r.uom_id)) map[r.uom_id[0]] = { id: r.uom_id[0], name: r.uom_id[1] }; });
                return Object.values(map).sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
            });
            return res.status(200).json({ result: units });
        }

        if (action === "get_supplies") {
            const query = body.query || "";
            const domain = SUPPLIES_DOMAIN();
            if (query) domain.push(["name", "ilike", query]);
            if (body.barcode) domain.push(["barcode", "ilike", String(body.barcode)]);
            if (Number(body.uom_id)) domain.push(["uom_id", "=", Number(body.uom_id)]);
            // "product_properties" guarda as propriedades criadas na categoria (aqui: "Validade"); se o campo não existir, segue sem ele
            let result;
            try {
                result = await execute("product.template", "search_read", [domain], {
                    fields: ["id", "name", "barcode", "standard_price", "qty_available", "uom_id", "product_properties"],
                    order: "name asc",
                    limit: 500
                });
            } catch (e) {
                console.warn("Propriedades do produto indisponíveis, listando sem Validade:", e.message);
                result = await execute("product.template", "search_read", [domain], {
                    fields: ["id", "name", "barcode", "standard_price", "qty_available", "uom_id"],
                    order: "name asc",
                    limit: 500
                });
            }
            // acha a propriedade "Validade" (data) de cada produto: vem como "AAAA-MM-DD" ou vazio
            const semAcento = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
            (result || []).forEach(r => {
                const props = Array.isArray(r.product_properties) ? r.product_properties : [];
                const p = props.find(x => x && (semAcento(x.string) === "validade" || semAcento(x.name) === "validade"));
                let v = p ? p.value : false;
                r.expiry_date = (typeof v === "string" && v) ? v.slice(0, 10) : false;
                delete r.product_properties;
            });

            // Data da ÚLTIMA ENTRADA de cada suprimento: mesma regra do "Histórico de movimentações" do Odoo
            // filtrado por Concluído + Entrada (recebimentos). Sempre pega a data mais recente, então se atualiza sozinha.
            const ultimaEntrada = {};
            const tmplIds = (result || []).map(r => r.id);
            if (tmplIds.length > 0) {
                try {
                    const variantes = await execute("product.product", "search_read", [[["product_tmpl_id", "in", tmplIds], ["active", "in", [true, false]]]], { fields: ["id", "product_tmpl_id"], limit: 5000 });
                    const tmplDaVariante = {};
                    (variantes || []).forEach(v => { if (Array.isArray(v.product_tmpl_id)) tmplDaVariante[v.id] = v.product_tmpl_id[0]; });
                    const varIds = Object.keys(tmplDaVariante).map(Number);
                    if (varIds.length > 0) {
                        const domEntradas = [["product_id", "in", varIds], ["state", "=", "done"], ["picking_id.picking_type_id.code", "=", "incoming"]];
                        const registrar = (prodId, data) => {
                            const t = tmplDaVariante[prodId];
                            if (t && data && (!ultimaEntrada[t] || data > ultimaEntrada[t])) ultimaEntrada[t] = data;
                        };
                        try {
                            const grupos = await execute("stock.move.line", "read_group", [domEntradas, ["date:max"], ["product_id"]], { lazy: false });
                            (grupos || []).forEach(g => registrar(idDe(g.product_id), g.date));
                        } catch (e) {
                            console.warn("read_group de entradas indisponível, usando a busca linha a linha:", e.message);
                            const linhas = await execute("stock.move.line", "search_read", [domEntradas], { fields: ["product_id", "date"], order: "date desc", limit: 10000 });
                            (linhas || []).forEach(l => registrar(idDe(l.product_id), l.date));
                        }
                    }
                } catch (e) {
                    console.warn("Não foi possível buscar a última entrada dos suprimentos:", e.message);
                }
            }
            (result || []).forEach(r => { r.last_entry_date = ultimaEntrada[r.id] || false; });

            return res.status(200).json({ result: result || [] });
        }

        // AÇÃO: PREVISÃO DE REPOSIÇÃO (só produtos de VENDA; matéria-prima fica de fora)
        // Devolve, por produto, o estoque atual e a quantidade vendida no período (pedidos Confirmados = sale + done;
        // orçamentos/rascunhos e cancelados não entram). A média por dia, os dias de estoque e o semáforo
        // são calculados na tela. date_from/date_to chegam em UTC, já convertidos do horário local pelo navegador.
        if (action === "get_replenishment") {
            const categoryId = Number(body.category_id) || 0;
            const prodDomain = [
                ...PRODUCT_BASE_DOMAIN,
                ["categ_id.complete_name", "not ilike", "MATÉRIA PRIMA"],
                ["categ_id.complete_name", "not ilike", "MATERIA PRIMA"]
            ];
            if (categoryId) prodDomain.push(["categ_id", "child_of", categoryId]);

            const lineDomain = [
                ["display_type", "=", false],
                ["order_id.state", "in", ["sale", "done"]]
            ];
            if (body.date_from) lineDomain.push(["order_id.date_order", ">=", body.date_from]);
            if (body.date_to) lineDomain.push(["order_id.date_order", "<=", body.date_to]);

            // produtos e vendas são independentes: buscados ao mesmo tempo, e as vendas já vêm somadas pelo Odoo
            const [products, vendas] = await Promise.all([
                execute("product.template", "search_read", [prodDomain], {
                    fields: ["id", "name", "qty_available", "categ_id"],
                    order: "name asc",
                    limit: 1000
                }),
                vendasPorTemplate(lineDomain)
            ]);
            const soldByTemplate = vendas.qty;

            const result = (products || []).map(p => ({
                id: p.id,
                name: p.name,
                category: Array.isArray(p.categ_id) ? p.categ_id[1] : "Sem Categoria",
                qty_available: Number(p.qty_available) || 0,
                sold: soldByTemplate[p.id] || 0
            }));
            return res.status(200).json({ result });
        }

        // AÇÃO: MARGEM DE LUCRO POR PRODUTO (só produtos de VENDA; matéria-prima fica de fora)
        // Preço de venda e custo são os CADASTRADOS no produto (list_price / standard_price).
        // O período (date_from/date_to, em UTC, opcionais) só serve para somar o que foi vendido de cada produto
        // (pedidos Confirmados = sale + done): quantidade e valor líquido (já com desconto, sem impostos),
        // usados para a Margem Ponderada e a Margem Real. Sem datas = todo o histórico.
        if (action === "get_margins") {
            const categoryId = Number(body.category_id) || 0;
            const prodDomain = [
                ...PRODUCT_BASE_DOMAIN,
                ["categ_id.complete_name", "not ilike", "MATÉRIA PRIMA"],
                ["categ_id.complete_name", "not ilike", "MATERIA PRIMA"]
            ];
            if (categoryId) prodDomain.push(["categ_id", "child_of", categoryId]);

            const lineDomain = [
                ["display_type", "=", false],
                ["order_id.state", "in", ["sale", "done"]]
            ];
            if (body.date_from) lineDomain.push(["order_id.date_order", ">=", body.date_from]);
            if (body.date_to) lineDomain.push(["order_id.date_order", "<=", body.date_to]);

            const [products, vendas] = await Promise.all([
                execute("product.template", "search_read", [prodDomain], {
                    fields: ["id", "name", "categ_id", "list_price", "standard_price"],
                    order: "name asc",
                    limit: 1000
                }),
                vendasPorTemplate(lineDomain)
            ]);
            const qtyByTemplate = vendas.qty;
            const netByTemplate = vendas.net;

            const result = (products || []).map(p => ({
                id: p.id,
                name: p.name,
                category: Array.isArray(p.categ_id) ? p.categ_id[1] : "Sem Categoria",
                list_price: Number(p.list_price) || 0,
                standard_price: Number(p.standard_price) || 0,
                sold_qty: qtyByTemplate[p.id] || 0,
                sold_net: netByTemplate[p.id] || 0
            }));
            return res.status(200).json({ result });
        }

        // AÇÃO: PRODUTOS MAIS VENDIDOS / PARADOS (só produtos de VENDA; matéria-prima fica de fora)
        // Soma, por produto, a quantidade e o valor líquido vendidos no período (pedidos Confirmados = sale + done).
        // Devolve também estoque (qty_available = todos os locais), custo e preço de tabela cadastrados.
        // Produtos arquivados que venderam no período entram (para o ranking ficar completo);
        // produtos sem vendas (modo "Parados") são só os ativos do catálogo.
        if (action === "get_best_sellers") {
            const categoryId = Number(body.category_id) || 0;
            const baseDomain = [
                ...PRODUCT_BASE_DOMAIN,
                ["categ_id.complete_name", "not ilike", "MATÉRIA PRIMA"],
                ["categ_id.complete_name", "not ilike", "MATERIA PRIMA"]
            ];
            if (categoryId) baseDomain.push(["categ_id", "child_of", categoryId]);

            const lineDomain = [
                ["display_type", "=", false],
                ["order_id.state", "in", ["sale", "done"]]
            ];
            if (body.date_from) lineDomain.push(["order_id.date_order", ">=", body.date_from]);
            if (body.date_to) lineDomain.push(["order_id.date_order", "<=", body.date_to]);
            const fields = ["id", "name", "categ_id", "list_price", "standard_price", "qty_available"];
            // vendas (já somadas pelo Odoo) e catálogo ativo são independentes: buscados ao mesmo tempo
            const [vendas, active] = await Promise.all([
                vendasPorTemplate(lineDomain),
                execute("product.template", "search_read", [baseDomain], {
                    fields, order: "name asc", limit: 1000
                })
            ]);
            const qtyByTemplate = vendas.qty;
            const netByTemplate = vendas.net;
            const soldIds = Object.keys(qtyByTemplate).map(Number);
            // (arquivados que venderam no período entram abaixo)
            const known = new Set((active || []).map(p => p.id));
            const missing = soldIds.filter(id => !known.has(id));
            let archived = [];
            if (missing.length) {
                archived = await execute("product.template", "search_read", [[...baseDomain, ["id", "in", missing]]], {
                    fields, limit: 1000, context: { active_test: false }
                });
            }

            const result = [...(active || []), ...(archived || [])].map(p => ({
                id: p.id,
                name: p.name,
                category: Array.isArray(p.categ_id) ? p.categ_id[1] : "Sem Categoria",
                list_price: Number(p.list_price) || 0,
                standard_price: Number(p.standard_price) || 0,
                stock: Number(p.qty_available) || 0,
                sold_qty: qtyByTemplate[p.id] || 0,
                sold_net: netByTemplate[p.id] || 0
            }));
            return res.status(200).json({ result });
        }

        // AÇÃO PADRÃO: PRODUTOS (apenas tipo "Mercadorias" com "Vendas" marcado; categoria opcional)
        const query = body.query || "";
        const categoryId = Number(body.category_id) || 0;
        const domain = [...PRODUCT_BASE_DOMAIN];
        if (categoryId) domain.push(["categ_id", "child_of", categoryId]);
        if (query) domain.push(["name", "ilike", query]);
        const result = await execute("product.template", "search_read", [domain], {
            fields: ["id", "name", "list_price", "standard_price", "qty_available", "type", "categ_id"],
            order: "name asc",
            limit: 100
        });

        return res.status(200).json({ result: result || [] });

    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
}
