#!/usr/bin/env node
'use strict';
/* Liga o recrutamento ao server.js do AXIS sem você editar à mão.
   Uso (na pasta do servidor, onde estão server.js e recrutamento.js):
       node aplicar-no-servidor.js
   Faz cópia de segurança (server.js.bak), é seguro rodar de novo (não duplica) e confere o resultado. */
const fs = require('fs'), path = require('path');
const alvo = path.resolve(process.argv[2] || 'server.js');
let s = fs.readFileSync(alvo, 'utf8');
if (s.indexOf("require('./recrutamento')") >= 0) { console.log('Já está aplicado em ' + alvo + '. Nada a fazer.'); process.exit(0); }
if (!fs.existsSync(path.join(path.dirname(alvo), 'recrutamento.js'))) { console.error('Copie recrutamento.js para a mesma pasta do server.js antes.'); process.exit(1); }
function troca(ancora, novo, nome) {
  const n = s.split(ancora).length - 1;
  if (n !== 1) { console.error('Não achei o ponto "' + nome + '" (' + n + ' ocorrências). Seu server.js é diferente do esperado; nada foi alterado.'); process.exit(1); }
  s = s.replace(ancora, () => novo);
}
troca("const AGENDA_OK = () =>",
  "/* Recrutamento (Trabalhe Conosco) — ver recrutamento.js */\nconst REC = require('./recrutamento')({ E: E, autorizar: autorizar });\nconst AGENDA_OK = () =>", 'AGENDA_OK');
troca("    const fim = (s, o) =>",
  "    /* o portal público fica em outro endereço: libera só as rotas do recrutamento (REC_ALLOWED_ORIGIN = endereço do portal; vazio = qualquer) */\n    if ((req.url || '').split('?')[0].indexOf('/api/recrutamento/') === 0) cors['Access-Control-Allow-Origin'] = E.REC_ALLOWED_ORIGIN || '*';\n    const fim = (s, o) =>", 'CORS');
troca("agenda: AGENDA_OK() }", "agenda: AGENDA_OK(), recrutamento: REC.config() }", 'GET de saúde');
troca("(rota.indexOf('/esocial/') === 0 ? esocialRota(req, rota, t)",
  "(rota.indexOf('/api/recrutamento/') === 0 ? REC.rota(req, rota, t) : rota.indexOf('/esocial/') === 0 ? esocialRota(req, rota, t)", 'roteamento');
fs.copyFileSync(alvo, alvo + '.bak');
fs.writeFileSync(alvo, s);
try { new (require('vm').Script)(s, { filename: alvo }); } catch (e) { fs.copyFileSync(alvo + '.bak', alvo); console.error('Erro de sintaxe após aplicar; revertido: ' + e.message); process.exit(1); }
console.log('Pronto. Alterado: ' + alvo + ' (cópia em server.js.bak). Reinicie o servidor.');
