/**
 * Freeway — envio dos e-mails da caixa importacoes@indbb.com.br
 *
 * Roda DENTRO da caixa importacoes@ (o script lê o Gmail de quem o instala).
 * A cada 10 minutos manda ao Freeway os e-mails novos que citam um pedido
 * (GOC/BBI) ou falam de embarque. O Freeway guarda sem duplicar, liga cada
 * e-mail ao pedido e mostra na página do pedido; a IA também passa a ler.
 *
 * Instalação (uma vez, logado como importacoes@indbb.com.br):
 * 1. script.google.com → Novo projeto → cole este arquivo.
 * 2. Configurações do projeto (engrenagem) → Propriedades do script →
 *    adicione FREEWAY_KEY com a chave gdk_ do Freeway (criada por um
 *    administrador do Freeway no console do GoDeploy, tipo "app").
 * 3. Rode a função `instalar` uma vez e autorize o acesso ao Gmail.
 *    Ela cria o gatilho de 10 em 10 minutos e manda os últimos 30 dias.
 *
 * Para parar: rode `desinstalar` (apaga o gatilho).
 */

const FREEWAY_URL = 'https://freeway.devgogroup.com/api/inbound/email';
const POR_ENVIO = 25;
const MAX_TEXTO = 20000;

// Só vão e-mails de importação: pedido citado no assunto/texto ou termos de embarque no assunto.
const PEDIDO = /\b(GOC|BBI)\s?-?\d{5}/i;
const ASSUNTO = /embarque|shipment|booking|desembara|duimp|\bdi\b|\bbl\b|invoice|packing|\bfci\b|container|contêiner|conteiner|\beta\b|\betd\b|despach|frete|numer[aá]rio/i;

function instalar() {
  desinstalar();
  ScriptApp.newTrigger('enviarNovos').timeBased().everyMinutes(10).create();
  enviarDesde_(Math.floor(Date.now() / 1000) - 30 * 86400);
}

function desinstalar() {
  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === 'enviarNovos') ScriptApp.deleteTrigger(t);
  }
}

/** Gatilho: e-mails desde a última execução (com 1 h de folga; o Freeway ignora repetidos). */
function enviarNovos() {
  const props = PropertiesService.getScriptProperties();
  const desde = Number(props.getProperty('DESDE') || Math.floor(Date.now() / 1000) - 86400);
  enviarDesde_(desde - 3600);
}

function enviarDesde_(desde) {
  const props = PropertiesService.getScriptProperties();
  const chave = props.getProperty('FREEWAY_KEY');
  if (!chave) throw new Error('Falta a propriedade FREEWAY_KEY (chave gdk_ do Freeway).');
  const inicio = Math.floor(Date.now() / 1000);
  const lote = [];
  let enviados = 0;
  for (let pagina = 0; pagina < 20; pagina++) {
    const threads = GmailApp.search('after:' + desde + ' -in:chats -in:spam -in:trash', pagina * 50, 50);
    if (!threads.length) break;
    for (const t of threads) {
      for (const m of t.getMessages()) {
        if (m.getDate().getTime() / 1000 < desde) continue;
        const assunto = m.getSubject() || '';
        const texto = m.getPlainBody() || '';
        if (!PEDIDO.test(assunto) && !PEDIDO.test(texto) && !ASSUNTO.test(assunto)) continue;
        lote.push({
          id: m.getId(),
          thread: t.getId(),
          date: m.getDate().toISOString(),
          from: m.getFrom(),
          to: m.getTo(),
          cc: m.getCc(),
          subject: assunto,
          body: texto.slice(0, MAX_TEXTO),
          attachments: m.getAttachments({ includeInlineImages: false }).map(function (a) {
            return { name: a.getName(), mime: a.getContentType(), size: a.getSize() };
          }),
        });
        if (lote.length >= POR_ENVIO) enviados += enviar_(chave, lote.splice(0));
      }
    }
    if (threads.length < 50) break;
  }
  if (lote.length) enviados += enviar_(chave, lote.splice(0));
  props.setProperty('DESDE', String(inicio));
  console.log('Freeway: ' + enviados + ' e-mail(s) enviados');
}

function enviar_(chave, mensagens) {
  const r = UrlFetchApp.fetch(FREEWAY_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + chave },
    payload: JSON.stringify({ messages: mensagens }),
    muteHttpExceptions: true,
  });
  const code = r.getResponseCode();
  if (code !== 200) throw new Error('Freeway respondeu ' + code + ': ' + r.getContentText().slice(0, 300));
  return mensagens.length;
}
