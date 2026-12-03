// ==UserScript==
// @name         Osir - ERP Exibir Protocolo Original de Pendência
// @namespace    https://github.com/Lucashackd/Scripts-Osirnet
// @version      1.11.1
// @description  Em "Pendência de Material/Equipamento", adiciona o botão "Exibir o Protocolo Original": abre em um iFrame a visão geral (somente leitura) do protocolo citado em "--- Solicitação Original ---".
// @match        https://erp.osirnet.com.br/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * ARQUITETURA (cada módulo tem uma responsabilidade; só o Bootstrap conhece todos)
 *
 *   Net              -> hooks de fetch/XHR: captura token, observa GET/POST e extrai IDs das respostas
 *   Auth             -> candidatos a token (rede primeiro, storage depois) e decodificação do JWT
 *   Api              -> GET autenticado com fallback de token e timeout (somente leitura)
 *   ReactReader      -> leitura defensiva do React Fiber (genérica, sem nomes fixos)
 *   OriginalProtocol -> acha o "Protocolo N" em "--- Solicitação Original ---" no card "Demanda do Cliente"
 *   Resolver         -> protocolo -> assignmentId (valida sempre com GetSolicitationInformations)
 *   Overview         -> carrega informações, histórico, patrimônios alocados, consumo interno e anexos
 *   Sanitize         -> reduz o HTML vindo da API a uma lista curta de tags seguras
 *   Renderer         -> monta o documento HTML (srcdoc) equivalente ao diálogo "Visão geral"
 *   Modal / Toast    -> interface (overlay + iFrame + lightbox de imagens)
 *   Bootstrap        -> injeta/remove o botão conforme a página
 *
 * Regras seguidas (anexo "Texto_de_OS"): nenhum clique artificial, nenhum modal aberto para ler dados,
 * nenhuma escrita no estado do React e nenhuma requisição de escrita iniciada pelo script;
 * POSTs feitos pelo próprio ERP são apenas observados, sem repetição ou alteração.
 */
(function () {
  'use strict';

  /* ======================================================================
   * 0. CONFIGURAÇÃO
   * ==================================================================== */
  const CONFIG = {
    VERSAO: '1.11.1',
    CATEGORIA_ALVO: 'Pendência de Material/Equipamento',
    BOTAO_TEXTO: 'Exibir o Protocolo Original',
    API_PORTA: '45701',
    API_PREFIXO: '/api/v1/',
    POLL_MS: 800,
    TIMEOUT_MS: 20000,
    MAX_REPLAYS: 8,
    RESOLVER_KEY: 'tmProtocoloOriginal.resolverUrl',
    CACHE_KEY: 'tmProtocoloOriginal.cache',
  };

  const IDS = {
    botao: 'tm-protocolo-original-button',
    modal: 'tm-protocolo-original-modal',
    lightbox: 'tm-protocolo-original-lightbox',
    estilo: 'tm-protocolo-original-style',
    toast: 'tm-protocolo-original-toast',
  };

  /* ======================================================================
   * 1. UTILITÁRIOS
   * ==================================================================== */
  const log = (...a) => console.log('[Protocolo Original]', ...a);
  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  const norm = (s) =>
    String(s == null ? '' : s)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const txt = (v) => {
    if (v == null) return '';
    if (typeof v === 'object') return String(v.title ?? v.name2 ?? v.name ?? '');
    return String(v);
  };

  const fmtData = (iso, comHora = true) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(iso || ''));
    if (!m) return '';
    const d = `${m[3]}/${m[2]}/${m[1]}`;
    return comHora && m[4] ? `${d} ${m[4]}:${m[5]}` : d;
  };

  const fmtHora = (iso) => {
    const m = /[T ](\d{2}):(\d{2})/.exec(String(iso || ''));
    return m ? `${m[1]}:${m[2]}` : '';
  };

  const fmtQtd = (valor, simbolo) => {
    const num = Number(valor);
    if (!Number.isFinite(num)) return '';
    const textoNum = Number.isInteger(num) ? String(num) : num.toLocaleString('pt-BR', { maximumFractionDigits: 4 });
    return [textoNum, simbolo ? String(simbolo).trim() : ''].filter(Boolean).join(' ');
  };

  const curto = (url, max = 150) => {
    try {
      const u = new URL(url, location.href);
      const s = u.pathname + u.search;
      return s.length > max ? s.slice(0, max) + '…' : s;
    } catch (_) {
      return String(url).slice(0, max);
    }
  };

  class ErroFluxo extends Error {
    constructor(codigo, mensagem, extra) {
      super(mensagem);
      this.codigo = codigo;
      this.extra = extra || null;
    }
  }

  /* ======================================================================
   * 2. REDE: hooks de fetch/XHR (instalados em document-start)
   * ==================================================================== */
  const JWT_RE = /^[\w-]+\.[\w-]+\.[\w-]+$/;

  const Net = (() => {
    const tokens = [];
    const aprendidos = new Map();
    const observados = new Map();
    const idsResposta = new Map();
    let origemApi = null;

    const origemApiPadrao = () =>
      `${location.protocol}//${location.hostname}:${CONFIG.API_PORTA}`;

    const ehUrlApi = (raw) => {
      try {
        const u = new URL(raw, location.href);
        return u.hostname === location.hostname && /^https?:$/.test(u.protocol);
      } catch (_) {
        return false;
      }
    };

    const jwtExpirado = (jwt) => {
      try {
        const p = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(p + '='.repeat((4 - (p.length % 4)) % 4));
        const payload = JSON.parse(
          new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
        );
        return Boolean(payload && payload.exp && payload.exp * 1000 <= Date.now() + 15000);
      } catch (_) {
        return false;
      }
    };

    const guardarToken = (valor) => {
      const bruto = String(valor || '').replace(/^Bearer\s+/i, '').trim();
      if (!JWT_RE.test(bruto) || jwtExpirado(bruto)) return;
      const i = tokens.indexOf(bruto);
      if (i === 0) return;
      if (i > 0) tokens.splice(i, 1);
      tokens.unshift(bruto);
      if (tokens.length > 5) tokens.length = 5;
    };

    const protocoloAtual = () => {
      for (const j of [window, window.parent, window.top]) {
        try {
          const m = /customer-attendance\/(\d+)/.exec(j.location.hash);
          if (m) return m[1];
        } catch (_) {}
      }
      return null;
    };

    const protocoloOriginalVisivel = () => {
      const marcador = /Solicita[çc][ãa]o\s+Original[\s\S]{0,80}?Protocolo\s*[:#]?\s*(\d{4,})/i;
      const titulos = Array.from(document.querySelectorAll('p'))
        .filter((p) => norm(p.textContent) === 'demanda do cliente')
        .sort((a, b) => (b.getClientRects().length > 0 ? 1 : 0) - (a.getClientRects().length > 0 ? 1 : 0));

      for (const titulo of titulos) {
        const card = titulo.closest('[role="presentation"]') || titulo.parentElement?.parentElement?.parentElement;
        const m = marcador.exec(card?.textContent || '');
        if (m) return m[1];
      }

      return null;
    };

    const numeroNa = (texto, numero) => {
      if (!texto || !numero) return false;
      return new RegExp('(?<!\\d)' + String(numero) + '(?!\\d)').test(String(texto));
    };

    const textoCorpo = (body) => {
      if (typeof body === 'string') return body;

      try {
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();

        if (typeof FormData !== 'undefined' && body instanceof FormData) {
          return Array.from(body.entries())
            .filter(([, v]) => typeof v === 'string')
            .map(([k, v]) => `${k}=${v}`)
            .join('&');
        }
      } catch (_) {}

      return '';
    };

    const coletarAssignmentIds = (json) => {
      const ids = new Set();
      const vistos = new WeakSet();

      (function andar(v, d) {
        if (!v || typeof v !== 'object' || d > 8 || vistos.has(v) || ids.size >= 30) return;
        vistos.add(v);

        for (const [k, x] of Object.entries(v)) {
          if (k === 'assignmentId' && Number.isFinite(Number(x)) && Number(x) > 0) {
            ids.add(Number(x));
          }

          if (k === 'assignment' && x && typeof x === 'object' && Number.isFinite(Number(x.id)) && Number(x.id) > 0) {
            ids.add(Number(x.id));
          }

          if (x && typeof x === 'object') andar(x, d + 1);
        }
      })(json, 0);

      return Array.from(ids);
    };

    const registrarResposta = (json, observacao) => {
      const ids = coletarAssignmentIds(json);

      for (const id of ids) {
        const existentes = idsResposta.get(id) || new Set();
        existentes.add(observacao);
        if (idsResposta.has(id)) {
          idsResposta.delete(id);
        } else if (idsResposta.size >= 40) {
          const maisAntigo = idsResposta.keys().next().value;
          if (maisAntigo !== undefined) idsResposta.delete(maisAntigo);
        }
        idsResposta.set(id, existentes);
      }
    };

    const anotarOrigem = (rawUrl) => {
      try {
        const u = new URL(rawUrl, location.href);
        if (u.hostname !== location.hostname || !/^https?:$/.test(u.protocol)) return;

        const ehPrefixoApi = u.pathname.toLowerCase().startsWith(CONFIG.API_PREFIXO.toLowerCase());
        const ehPortaApi = u.port === String(CONFIG.API_PORTA);
        if (!ehPrefixoApi && !ehPortaApi) return;

        origemApi = u.origin;
      } catch (_) {}
    };

    const aprender = (metodo, rawUrl, body) => {
      try {
        if (!ehUrlApi(rawUrl)) return null;

        anotarOrigem(rawUrl);

        const protoOriginal = protocoloOriginalVisivel();
        const protoTela = protocoloAtual();
        const u = new URL(rawUrl, location.href);
        const completo = u.pathname + u.search;
        const corpo = textoCorpo(body);

        const encontrados = [protoOriginal, protoTela]
          .filter((x, i, a) => x && a.indexOf(x) === i && (numeroNa(completo, x) || numeroNa(corpo, x)));

        const metodoNorm = String(metodo || 'GET').toUpperCase();

        if (!encontrados.length && metodoNorm !== 'POST') return null;

        const exemplo = curto(rawUrl);
        const chave = `${metodoNorm} ${exemplo}`;

        if (observados.has(chave)) {
          observados.delete(chave);
        } else if (observados.size >= 50) {
          const maisAntiga = observados.keys().next().value;
          if (maisAntiga !== undefined) observados.delete(maisAntiga);
        }

        observados.set(chave, {
          metodo: metodoNorm,
          endpoint: exemplo,
          correspondeAoProtocoloOriginal: !!(protoOriginal && encontrados.includes(protoOriginal)),
          correspondeAIdDaTela: !!(protoTela && encontrados.includes(protoTela)),
        });

        if (metodoNorm === 'GET') {
          const baseApi = origemApi || origemApiPadrao();
          for (const refProto of [protoOriginal, protoTela]) {
            if (refProto && numeroNa(completo, refProto)) {
              const shape = baseApi + completo.replace(
                new RegExp('(?<!\\d)' + refProto + '(?!\\d)', 'g'),
                '{protocolo}'
              );

              if (!aprendidos.has(shape)) aprendidos.set(shape, { shape, exemplo });
            }
          }
        }

        return {
          observacao: `${metodoNorm} ${exemplo}`,
          encontrados,
        };
      } catch (_) {
        return null;
      }
    };

    const lerCabecalho = (h, nome) => {
      if (!h) return '';

      try {
        if (typeof Headers !== 'undefined' && h instanceof Headers) return h.get(nome) || '';

        if (Array.isArray(h)) {
          const par = h.find((p) => p && String(p[0]).toLowerCase() === nome);
          return par ? par[1] : '';
        }

        const k = Object.keys(h).find((x) => x.toLowerCase() === nome);
        return k ? h[k] : '';
      } catch (_) {
        return '';
      }
    };

    const hookFetch = () => {
      const original = window.fetch;
      if (typeof original !== 'function') return;

      window.fetch = function (input, init) {
        let observacao = null;

        try {
          const url = typeof input === 'string' ? input : (input && input.url) || String(input);
          const metodo = (init && init.method) || (input && input.method) || 'GET';

          if (ehUrlApi(url)) {
            const auth = lerCabecalho(init && init.headers, 'authorization') ||
              lerCabecalho(input && input.headers, 'authorization');

            if (auth) guardarToken(auth);

            observacao = aprender(metodo, url, init && init.body);
          }
        } catch (_) {}

        const promessa = original.apply(this, arguments);

        if (observacao) {
          try {
            Promise.resolve(promessa)
              .then((res) => {
                if (!res || typeof res.clone !== 'function') return;

                return res.clone()
                  .json()
                  .then((json) => registrarResposta(json, observacao.observacao))
                  .catch(() => {});
              })
              .catch(() => {});
          } catch (_) {}
        }

        return promessa;
      };
    };

    const hookXhr = () => {
      if (typeof XMLHttpRequest === 'undefined') return;

      const P = XMLHttpRequest.prototype;
      const open = P.open;
      const setHeader = P.setRequestHeader;
      const send = P.send;

      P.open = function (metodo, url) {
        try {
          this.__tmpo = { metodo, url: String(url) };
        } catch (_) {}

        return open.apply(this, arguments);
      };

      P.setRequestHeader = function (nome, valor) {
        try {
          if (/^authorization$/i.test(nome) && this.__tmpo && ehUrlApi(this.__tmpo.url)) {
            guardarToken(valor);
          }
        } catch (_) {}

        return setHeader.apply(this, arguments);
      };

      P.send = function (body) {
        try {
          if (this.__tmpo && ehUrlApi(this.__tmpo.url)) {
            const observacao = aprender(this.__tmpo.metodo, this.__tmpo.url, body);

            if (observacao) {
              this.addEventListener('load', () => {
                try {
                  let json = this.responseType === 'json' ? this.response : null;

                  if (!json && typeof this.responseText === 'string') {
                    json = JSON.parse(this.responseText);
                  }

                  if (json) registrarResposta(json, observacao.observacao);
                } catch (_) {}
              }, { once: true });
            }
          }
        } catch (_) {}

        return send.apply(this, arguments);
      };
    };

    hookFetch();
    hookXhr();

    return {
      tokensCapturados: () => {
        for (let i = tokens.length - 1; i >= 0; i--) {
          if (jwtExpirado(tokens[i])) tokens.splice(i, 1);
        }
        return tokens.slice();
      },
      formasAprendidas: () => Array.from(aprendidos.values()),
      requisicoesObservadas: () => Array.from(observados.values()),
      idsObservados: () => Array.from(idsResposta.entries())
        .reverse()
        .map(([id, fontes]) => ({ id, fontes: Array.from(fontes) })),
      origemApi: () => origemApi || origemApiPadrao(),
      origemApiPadrao,
      protocoloAtual,
      protocoloOriginalVisivel,
    };
  })();

  /* ======================================================================
   * 3. AUTENTICAÇÃO
   * ==================================================================== */
  const Auth = {
    decodificar(jwt) {
      try {
        const p = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(p + '='.repeat((4 - (p.length % 4)) % 4));

        return JSON.parse(
          new TextDecoder().decode(
            Uint8Array.from(bin, (c) => c.charCodeAt(0))
          )
        );
      } catch (_) {
        return null;
      }
    },

    doStorage() {
      const achados = new Set();

      for (const st of [window.localStorage, window.sessionStorage]) {
        try {
          for (let i = 0; i < st.length; i++) {
            const v = st.getItem(st.key(i)) || '';
            (v.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g) || []).forEach((t) => achados.add(t));
          }
        } catch (_) {}
      }

      const agora = Date.now() + 30000;

      return Array.from(achados)
        .map((t) => ({ t, p: Auth.decodificar(t) }))
        .filter((x) => x.p && (!x.p.exp || x.p.exp * 1000 > agora))
        .sort((a, b) => {
          const sa = JSON.stringify(a.p.aud || '').includes('syngw') ? 1 : 0;
          const sb = JSON.stringify(b.p.aud || '').includes('syngw') ? 1 : 0;

          return sb - sa || (b.p.exp || 0) - (a.p.exp || 0);
        })
        .map((x) => x.t);
    },

    candidatos(preferido) {
      const lista = [preferido, ...Net.tokensCapturados(), ...Auth.doStorage()].filter(Boolean);
      return Array.from(new Set(lista));
    },
  };

  /* ======================================================================
   * 4. CLIENTE DA API (somente GET)
   * ==================================================================== */
  const Api = (() => {
    let funcionou = null;

    async function getUrl(url, permitirFallbackOrigem = true) {
      if (!nativeFetch) {
        throw new ErroFluxo('SEM_FETCH', 'fetch indisponível neste contexto.');
      }

      const candidatos = Auth.candidatos(funcionou);

      if (!candidatos.length) {
        throw new ErroFluxo(
          'SEM_TOKEN',
          'O script ainda não capturou um token de acesso. Aguarde a página terminar de carregar (ela faz chamadas à API) e tente de novo.'
        );
      }

      let ultimo = null;

      for (const token of candidatos) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), CONFIG.TIMEOUT_MS);

        try {
          const res = await nativeFetch(url, {
            method: 'GET',
            credentials: 'omit',
            cache: 'no-store',
            signal: ctrl.signal,
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + token,
            },
          });

          if (res.status === 401 || res.status === 403) {
            if (funcionou === token) funcionou = null;
            ultimo = new ErroFluxo(
              'HTTP_' + res.status,
              `HTTP ${res.status} em ${curto(url)}`,
              { status: res.status }
            );

            continue;
          }

          if (!res.ok) {
            throw new ErroFluxo(
              'HTTP_' + res.status,
              `HTTP ${res.status} em ${curto(url)}`,
              { status: res.status }
            );
          }

          const ct = String(res.headers.get('content-type') || '').toLowerCase();
          const texto = await res.text();
          const trimmed = texto.trim();

          if (ct.includes('text/html') || trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html') || trimmed.startsWith('<')) {
            if (permitirFallbackOrigem) {
              try {
                const u = new URL(url, location.href);
                const padrao = new URL(Net.origemApiPadrao());
                if (u.origin !== padrao.origin) {
                  u.protocol = padrao.protocol;
                  u.host = padrao.host;
                  return await getUrl(u.toString(), false);
                }
              } catch (_) {}
            }

            throw new ErroFluxo(
              'RESPOSTA_HTML',
              `A URL ${curto(url)} retornou HTML em vez de JSON (origem consultada: ${new URL(url, location.href).origin}).`
            );
          }

          let json;
          try {
            json = trimmed ? JSON.parse(trimmed) : null;
          } catch (_) {
            throw new ErroFluxo(
              'JSON_INVALIDO',
              `Resposta inválida (não-JSON) em ${curto(url)}`
            );
          }

          funcionou = token;

          if (json && json.success === false) {
            throw new ErroFluxo(
              'API',
              `A API recusou a consulta: ${[].concat(json.messages || []).join('; ') || curto(url)}`
            );
          }

          return json;
        } catch (e) {
          if (e && e.name === 'AbortError') {
            throw new ErroFluxo('TIMEOUT', `Tempo esgotado em ${curto(url)}`);
          }

          throw e;
        } finally {
          clearTimeout(timer);
        }
      }

      throw ultimo || new ErroFluxo('HTTP_401', 'Nenhum token foi aceito pela API.');
    }

    function get(caminho, params) {
      const u = new URL(
        Net.origemApi() + CONFIG.API_PREFIXO + String(caminho).replace(/^\/+/, '')
      );

      Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));

      return getUrl(u.toString());
    }

    return { get, getUrl };
  })();

  /* ======================================================================
   * 5. LEITOR DO REACT FIBER (genérico, defensivo)
   * ==================================================================== */
  const ReactReader = (() => {
    const chaveFiber = (el) =>
      Object.keys(el).find((k) => k.startsWith('__reactFiber$')) || null;

    const IGNORAR = new Set([
      '_owner',
      '_store',
      '_debugOwner',
      '_debugSource',
      'stateNode',
      'return',
      'child',
      'sibling',
      'alternate',
      'ref',
      '$$typeof',
    ]);

    function buscarStrings(
      raiz,
      predicado,
      { profundidade = 4, maxNos = 1500, maxAchados = 5 } = {}
    ) {
      const vistos = new WeakSet();
      const achados = [];
      let nos = 0;

      (function andar(v, d) {
        if (achados.length >= maxAchados || nos++ > maxNos || d > profundidade) return;

        if (typeof v === 'string') {
          if (predicado(v)) achados.push(v);
          return;
        }

        if (!v || typeof v !== 'object') return;
        if (v === window || (typeof Node !== 'undefined' && v instanceof Node)) return;
        if (vistos.has(v)) return;

        vistos.add(v);

        let chaves;

        try {
          chaves = Object.keys(v);
        } catch (_) {
          return;
        }

        for (const k of chaves) {
          if (IGNORAR.has(k)) continue;

          let filho;

          try {
            filho = v[k];
          } catch (_) {
            continue;
          }

          andar(filho, d + 1);
        }
      })(raiz, 0);

      return achados;
    }

    function stringsDoElemento(el, predicado, { ancestrais = 12 } = {}) {
      const chave = el && chaveFiber(el);
      if (!chave) return [];

      const out = [];
      let fiber = el[chave];

      for (let i = 0; fiber && i < ancestrais && out.length < 5; i++, fiber = fiber.return) {
        for (const slot of [fiber.memoizedProps, fiber.pendingProps, fiber.memoizedState]) {
          if (slot) out.push(...buscarStrings(slot, predicado));
        }
      }

      return out;
    }

    function stringsDosDescendentes(raiz, predicado, { maxElementos = 80 } = {}) {
      const out = [];

      const elementos = [
        raiz,
        ...Array.from(raiz.querySelectorAll('*')).slice(0, maxElementos),
      ];

      for (const e of elementos) {
        const chave = chaveFiber(e);

        if (!chave || out.length >= 5) continue;

        const f = e[chave];

        for (const slot of [f && f.memoizedProps, f && f.pendingProps]) {
          if (slot) {
            out.push(
              ...buscarStrings(slot, predicado, {
                profundidade: 3,
                maxNos: 400,
              })
            );
          }
        }
      }

      return out;
    }

    return {
      stringsDoElemento,
      stringsDosDescendentes,
      buscarStrings,
    };
  })();

  /* ======================================================================
   * 6. PROTOCOLO ORIGINAL (lido do card "Demanda do Cliente")
   * ==================================================================== */
  const OriginalProtocol = (() => {
    const MARCADOR = /Solicita[çc][ãa]o\s+Original[\s\S]{0,40}?Protocolo\s*[:#]?\s*(\d{4,})/i;

    function cards() {
      return Array.from(document.querySelectorAll('p'))
        .filter((p) => norm(p.textContent) === 'demanda do cliente')
        .map((p) =>
          p.closest('[role="presentation"]') ||
          (p.parentElement &&
            p.parentElement.parentElement &&
            p.parentElement.parentElement.parentElement)
        )
        .filter(Boolean)
        .sort((a, b) => (b.getClientRects().length > 0 ? 1 : 0) - (a.getClientRects().length > 0 ? 1 : 0));
    }

    const semTags = (x) => norm(String(x).replace(/<[^>]*>/g, ''));

    const assinatura = (card) =>
      norm((card.textContent || '').replace(/demanda do cliente/i, '')).slice(0, 25);

    function ler() {
      const lista = cards();

      for (const card of lista) {
        const m = MARCADOR.exec(card.textContent || '');

        if (m) {
          return {
            protocolo: m[1],
            origem: 'DOM (card Demanda do Cliente)',
          };
        }
      }

      for (const card of lista) {
        const sig = assinatura(card);
        if (sig.length < 10) continue;

        const valido = (x) =>
          MARCADOR.test(x) && semTags(x).includes(sig);

        const achados = [
          ...ReactReader.stringsDoElemento(card, valido),
          ...ReactReader.stringsDosDescendentes(card, valido),
        ];

        for (const x of achados) {
          const m = MARCADOR.exec(x);

          if (m) {
            return {
              protocolo: m[1],
              origem: 'estado React (validado contra o texto do card)',
            };
          }
        }
      }

      return null;
    }

    return { ler };
  })();

  /* ======================================================================
   * 7. RESOLVER: protocolo -> assignmentId
   * ==================================================================== */
  const Resolver = (() => {
    const PROIBIDO = /(start|stop|apropri|finish|finaliz|close|encerr|delet|remov|updat|save|creat|insert|send|forward|rout|cancel|confirm)/i;
    const PRIORIDADE = /(incident|protocol|attendance|assignment|solicitation)/i;

    const lerCache = () => {
      try {
        return JSON.parse(sessionStorage.getItem(CONFIG.CACHE_KEY) || '{}');
      } catch (_) {
        return {};
      }
    };

    const gravarCache = (protocolo, assignmentId) => {
      try {
        const c = lerCache();
        c[protocolo] = assignmentId;
        sessionStorage.setItem(CONFIG.CACHE_KEY, JSON.stringify(c));
      } catch (_) {}
    };

    async function validar(assignmentId, protocolo) {
      const r = await Api.get(
        'ServiceDesk/AssignmentIncidents/GetSolicitationInformations',
        { assignmentId }
      );

      const info = r && r.response;

      if (!info) return null;

      const titulo = info.assignment && info.assignment.title;

      if (
        String(info.id) === String(protocolo) ||
        (titulo && titulo.includes('Protocolo ' + protocolo))
      ) {
        return info;
      }

      return null;
    }

    function coletarIds(json) {
      const ids = new Set();
      const vistos = new WeakSet();

      (function andar(v, d) {
        if (!v || typeof v !== 'object' || d > 6 || vistos.has(v) || ids.size > 10) return;

        vistos.add(v);

        for (const [k, x] of Object.entries(v)) {
          if (
            k === 'assignmentId' &&
            Number.isFinite(Number(x)) &&
            Number(x) > 0
          ) {
            ids.add(Number(x));
          }

          if (
            k === 'assignment' &&
            x &&
            typeof x === 'object' &&
            Number.isFinite(Number(x.id))
          ) {
            ids.add(Number(x.id));
          }

          if (x && typeof x === 'object') andar(x, d + 1);
        }
      })(json, 0);

      return Array.from(ids);
    }

    function modelos() {
      const lista = [];
      const vistos = new Set();
      let manual = '';

      const adicionar = (shape, via) => {
        if (!shape || vistos.has(shape)) return;
        vistos.add(shape);
        lista.push({ shape, via });
      };

      try {
        manual = localStorage.getItem(CONFIG.RESOLVER_KEY) || '';
      } catch (_) {}

      if (manual) {
        adicionar(manual, 'endpoint informado manualmente');
      }

      Net.formasAprendidas()
        .filter((f) => !PROIBIDO.test(f.shape.replace(/^https?:\/\/[^/]+/, '')))
        .sort(
          (a, b) =>
            (PRIORIDADE.test(b.shape) ? 1 : 0) -
            (PRIORIDADE.test(a.shape) ? 1 : 0)
        )
        .slice(0, CONFIG.MAX_REPLAYS)
        .forEach((f) =>
          adicionar(f.shape, 'endpoint aprendido com a própria página')
        );

      adicionar(
        Net.origemApi() +
          CONFIG.API_PREFIXO +
          'Projects/Attendance/GetSolicitations?protocolId={protocolo}',
        'endpoint GetSolicitations (protocolId)'
      );

      return lista;
    }

    async function resolver(protocolo, passo) {
      const cache = lerCache()[protocolo];

      if (cache) {
        passo(`Conferindo cache: atividade ${cache}`);

        try {
          const info = await validar(cache, protocolo);

          if (info) {
            return {
              assignmentId: cache,
              info,
              via: 'cache da sessão',
            };
          }
        } catch (_) {}
      }

      const candidatosObservados = Net.idsObservados();

      const idsIniciais = [
        ...candidatosObservados.map((x) => ({
          id: x.id,
          via: 'resposta observada: ' + x.fontes.join('; '),
        })),
        {
          id: Number(Net.protocoloAtual()),
          via: 'teste do ID presente na rota atual',
        },
        {
          id: Number(protocolo),
          via: 'teste do próprio número do protocolo',
        },
      ]
        .filter((x) => Number.isFinite(x.id) && x.id > 0)
        .slice(0, CONFIG.MAX_REPLAYS);

      const jaTestados = new Set();

      for (const c of idsIniciais) {
        if (jaTestados.has(c.id)) continue;

        jaTestados.add(c.id);

        passo(`Validando atividade ${c.id} (${c.via})`);

        try {
          const info = await validar(c.id, protocolo);

          if (info) {
            gravarCache(protocolo, c.id);

            return {
              assignmentId: c.id,
              info,
              via: c.via,
            };
          }
        } catch (e) {
          passo(`  validação de ${c.id} falhou: ${e.message}`);
        }
      }

      const lista = modelos();

      if (!lista.length) {
        passo(
          'Nenhum GET com o protocolo na URL foi observado nesta página. POSTs não são repetidos; suas respostas são apenas examinadas quando o corpo/URL contém o protocolo.'
        );
      }

      for (const m of lista) {
        const url = new URL(
          m.shape.replace(/\{protocolo\}/g, protocolo),
          Net.origemApi()
        ).toString();

        passo(`Consultando ${curto(url)}`);

        let json;

        try {
          json = await Api.getUrl(url);
        } catch (e) {
          passo(`  falhou: ${e.message}`);
          continue;
        }

        const ids = coletarIds(json);

        passo(
          `  atividades encontradas na resposta: ${ids.join(', ') || 'nenhuma'}`
        );

        for (const id of ids) {
          try {
            const info = await validar(id, protocolo);

            if (info) {
              gravarCache(protocolo, id);

              return {
                assignmentId: id,
                info,
                via: m.via,
              };
            }
          } catch (e) {
            passo(`  validação de ${id} falhou: ${e.message}`);
          }
        }
      }

      return null;
    }

    return { resolver };
  })();

  /* ======================================================================
   * 8. CARGA DOS DADOS DA VISÃO GERAL
   * ==================================================================== */
  const Overview = {
    async carregar({ assignmentId, info }) {
      const [rep, patrimonies, internalProducts, anexos] = await Promise.allSettled([
        Api.get('Projects/Attendance/GetAssignmetReports', { assignmentId }),

        // Patrimônios alocados
        Api.get('Materials/Materials/GetAllocatedPatrimoniesByAssignment', {
          OrderBy: JSON.stringify([
            { PropertyName: 'patrimony.code', Dir: 'a' }
          ]),
          Page: 1,
          PageSize: 100,
          assignmentId,
        }),

        // Produtos - Consumo interno (materiais)
        Api.get('Materials/Materials/GetAllocatedProductsByAssignment', {
          OrderBy: JSON.stringify([
            { PropertyName: 'serviceProductCode', Dir: 'a' }
          ]),
          Page: 1,
          PageSize: 100,
          assignmentId,
        }),

        // Anexos do protocolo original
        Api.get('Projects/AssignmentsUploads', {
          OrderBy: JSON.stringify([
            { PropertyName: 'title', Dir: 'd' }
          ]),
          assignmentId,
          onlyAssigment: true,
          Page: 1,
          PageSize: 100,
        }),
      ]);

      const pega = (r) =>
        r.status === 'fulfilled'
          ? {
              ok: true,
              dados: r.value && r.value.response
            }
          : {
              ok: false,
              erro: r.reason && r.reason.message
            };

      return {
        info,
        reports: pega(rep),
        allocatedPatrimonies: pega(patrimonies),
        internalProducts: pega(internalProducts),
        attachments: pega(anexos),
      };
    },
  };

  /* ======================================================================
   * 9. SANITIZAÇÃO DO HTML VINDO DA API
   * ==================================================================== */
  const Sanitize = (() => {
    const PERMITIDAS = new Set([
      'B',
      'STRONG',
      'I',
      'EM',
      'U',
      'BR',
      'P',
      'SPAN',
      'DIV',
      'UL',
      'OL',
      'LI',
      'SMALL',
      'SUB',
      'SUP',
      'A',
    ]);

    function limpar(origem, destino) {
      for (const no of Array.from(origem.childNodes)) {
        if (no.nodeType === 3) {
          destino.appendChild(document.createTextNode(no.nodeValue));
        } else if (no.nodeType === 1) {
          const tag = no.tagName;

          if (tag === 'SCRIPT' || tag === 'STYLE') continue;

          if (PERMITIDAS.has(tag)) {
            const el = document.createElement(tag.toLowerCase());

            if (tag === 'A') {
              const href = no.getAttribute('href') || '';

              if (/^(https?:|mailto:|tel:)/i.test(href)) {
                el.setAttribute('href', href);
                el.setAttribute('target', '_blank');
                el.setAttribute('rel', 'noopener noreferrer');
              }
            }

            limpar(no, el);
            destino.appendChild(el);
          } else {
            limpar(no, destino);
          }
        }
      }
    }

    function html(bruto) {
      if (!bruto) return '';

      const doc = new DOMParser().parseFromString(
        String(bruto),
        'text/html'
      );

      const caixa = document.createElement('div');

      limpar(doc.body, caixa);

      return caixa.innerHTML;
    }

    return { html };
  })();

  /* ======================================================================
   * 10. RENDERER: documento HTML (srcdoc) equivalente ao diálogo "Visão geral"
   * ==================================================================== */
  const Renderer = (() => {
    const CSS = `
      *{box-sizing:border-box}
      body{margin:0;font:14px/1.45 Roboto,Arial,sans-serif;color:#37474f;background:#fff}
      .wrap{padding:16px 20px 24px}
      input[type=radio]{position:absolute;opacity:0;pointer-events:none}
      .tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid #e0e0e0;margin-bottom:16px;user-select:none;-webkit-user-select:none}
      .tabs label{padding:10px 16px;cursor:pointer;color:#607d8b;font-weight:500;border-bottom:2px solid transparent;user-select:none;-webkit-user-select:none}
      .tabs label:hover{background:#f5f7f8}
      .painel{display:none}
      #t1:checked~.tabs label[for=t1],
      #t2:checked~.tabs label[for=t2],
      #t3:checked~.tabs label[for=t3],
      #t4:checked~.tabs label[for=t4],
      #t5:checked~.tabs label[for=t5] {
        color: #1976d2;
        border-bottom-color: #1976d2;
      }

      #t1:checked~.paineis #p1,
      #t2:checked~.paineis #p2,
      #t3:checked~.paineis #p3,
      #t4:checked~.paineis #p4,
      #t5:checked~.paineis #p5 {
        display: block;
      }
      .cols{display:grid;grid-template-columns:minmax(280px,380px) 1fr;gap:0 28px;align-items:start}
      .col-esq{display:flex;flex-direction:column;gap:16px}
      .col-dir{min-width:0;display:flex;flex-direction:column;gap:16px;border-left:1px solid #e0e0e0;padding-left:28px}
      .row{display:grid;grid-template-columns:150px 1fr;gap:8px;padding:8px 0;border-bottom:1px solid #eceff1}
      .lbl{font-size:12px;color:#78909c;text-transform:uppercase}
      .val{word-break:break-word}
      .vazio{color:#b0bec5}
      .bloco{margin-top:0}
      .bloco>.lbl{margin-bottom:6px}
      .html{line-height:1.5;word-break:break-word;white-space:pre-line}
      .html p{margin:0 0 .5em}
      .relato-info{font-style:italic;color:#78909c;font-size:12px;margin-bottom:6px}
      .item{border:1px solid #e0e0e0;border-radius:4px;padding:10px 12px;margin-bottom:10px}
      .item-h{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;color:#546e7a;margin-bottom:6px}
      .item-h b{color:#37474f}
      .tag{background:#eceff1;border-radius:10px;padding:1px 8px;font-size:11px;font-weight:600;color:#546e7a}
      .tag.enc{background:#e8f5e9;color:#2e7d32}
      .tag.dev{background:#fff8e1;color:#8d6e00}
      .titulo-item{font-weight:600;margin-bottom:2px}
      .aviso{background:#fff8e1;border-left:3px solid #ffb300;padding:8px 12px;margin-bottom:12px;font-size:13px}
      .tabela-wrap{overflow-x:auto;border:1px solid #e0e0e0;border-radius:6px}
      table.dados-tab{width:100%;border-collapse:collapse;font-size:13px;background:#fff}
      table.dados-tab th,
      table.dados-tab td{padding:9px 12px;text-align:left;border-bottom:1px solid #eceff1;vertical-align:top}
      table.dados-tab th{background:#f5f7f8;color:#546e7a;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.3px;white-space:nowrap}
      table.dados-tab tbody tr:last-child td{border-bottom:0}
      table.dados-tab tbody tr:hover{background:#fafbfc}
      .anexos-resumo {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin: 0 0 12px;
        color: #78909c;
        font-size: 12px;
      }

      .anexos-grid {
        display: grid;
        grid-template-columns: repeat(
          auto-fill,
          minmax(210px, 1fr)
        );
        gap: 12px;
      }

      .anexo-card {
        display: flex;
        flex-direction: column;
        min-width: 0;
        border: 1px solid #e0e0e0;
        border-radius: 6px;
        overflow: hidden;
        background: #fff;
      }

      .anexo-preview {
        position: relative;
        height: 170px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #f5f7f8;
        overflow: hidden;
        color: #90a4ae;
      }

      .anexo-preview.tem-imagem {
        cursor: pointer;
      }

      .anexo-preview img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: contain;
        transition: transform .2s ease;
      }

      .anexo-preview img[hidden] {
        display: none;
      }

      .anexo-preview.tem-imagem:hover img {
        transform: scale(1.03);
      }

      .anexo-overlay {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        background: rgba(23, 33, 43, 0.52);
        color: #fff;
        opacity: 0;
        transition: opacity .18s ease;
        pointer-events: none;
      }

      .anexo-preview.tem-imagem:hover .anexo-overlay,
      .anexo-preview.tem-imagem:focus-visible .anexo-overlay {
        opacity: 1;
      }

      .anexo-overlay-icone {
        width: 38px;
        height: 38px;
        border-radius: 50%;
        background: rgba(25, 118, 210, 0.92);
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
      }

      .anexo-overlay-texto {
        font-size: 11px;
        font-weight: 500;
        letter-spacing: 0.2px;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
      }

      .anexo-preview .anexo-sem-preview {
        padding: 12px;
        text-align: center;
        font-size: 12px;
      }

      .anexo-info {
        flex: 1;
        display: flex;
        flex-direction: column;
        padding: 10px 11px;
      }

      .anexo-meta {
        font-size: 11px;
        color: #78909c;
        line-height: 1.5;
        word-break: break-word;
      }

      .anexo-acoes {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: auto;
        padding-top: 10px;
      }

      .anexo-acoes a {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        padding: 5px 11px;
        border: 1px solid #1976d2;
        border-radius: 4px;
        background: #fff;
        color: #1976d2;
        font-size: 11px;
        font-weight: 500;
        text-decoration: none;
        cursor: pointer;
        transition: background .15s ease, color .15s ease, box-shadow .15s ease;
      }

      .anexo-acoes a:hover {
        background: #1976d2;
        color: #fff;
        text-decoration: none;
        box-shadow: 0 1px 3px rgba(25, 118, 210, 0.25);
      }

      @media(max-width:720px) {
        .cols {
          grid-template-columns: 1fr;
        }

        .col-dir {
          border-left: 0;
          padding-left: 0;
          border-top: 1px solid #e0e0e0;
          padding-top: 16px;
        }

        .anexos-grid {
          grid-template-columns: repeat(
            auto-fill,
            minmax(155px, 1fr)
          );
        }

        .anexo-preview {
          height: 135px;
        }
      }
    `;

    const linha = (rotulo, valor) =>
      `<div class="row"><div class="lbl">${esc(rotulo)}</div><div class="val">${valor ? esc(valor) : '<span class="vazio">—</span>'}</div></div>`;

    const aviso = (msg) =>
      `<div class="aviso">${esc(msg)}</div>`;

    const celula = (valor) =>
      valor ? esc(valor) : '<span class="vazio">—</span>';

    const formatarRemessa = (item) => {
      const packing = item && item.patrimonyPackingList;
      if (!packing || !packing.date) return '';
      return fmtData(packing.date, false);
    };

    const formatarRetorno = (item) => {
      if (!item) return '';
      if (item.returnedDate) {
        const temHora = !/T00:00:00(?:\.0+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(String(item.returnedDate));
        return fmtData(item.returnedDate, temHora) || String(item.returnedDate);
      }
      if (Number(item.returned) === 1 || item.returned === true) {
        return 'Sim';
      }
      if (Number(item.returned) === 0 || item.returned === false) {
        return 'Não';
      }
      return '';
    };

    function painelGeral(info, reports) {
      const a = info.assignment || {};
      const m = a.solicitationCategoryMatrix || {};
      const tag = info.contractServiceTag || {};

      const local = a.companyPlace
        ? [
            a.companyPlace.code,
            a.companyPlace.name2 || a.companyPlace.name,
          ]
            .filter(Boolean)
            .join(' - ')
        : '';

      const blocoCategorias = [
        linha('Categoria 1', m.serviceCategory1),
      ];

      for (let i = 2; i <= 5; i++) {
        if (m['serviceCategory' + i]) {
          blocoCategorias.push(linha('Categoria ' + i, m['serviceCategory' + i]));
        }
      }

      blocoCategorias.push(
        linha('Solução', txt(info.solicitationSolution)),
        linha('Tipo de solicitação', txt(info.incidentType)),
        linha('Ponto de acesso', txt(info.authenticationAccessPoints)),
        linha('Catálogo de serviço', txt(info.catalogService)),
        linha('Contexto', txt(info.solicitationClassification)),
        linha('Problema', txt(info.solicitationProblem)),
        linha('Área', txt(info.sectorArea)),
        linha('Equipe', txt(info.team)),
        linha('Atendente', txt(a.responsible)),
        linha('Usuário criador do registro', a.createdByName)
      );

      const blocoAtendimento = [
        linha('Status', txt(info.incidentStatus)),
        linha('Situação', txt(info.solicitationSla)),
        linha('Cliente', txt(info.client)),
        linha('Solicitante', txt(a.requestor)),
        linha('Abertura', fmtData(a.beginningDate)),
        linha('Prazo (SLA)', fmtData(a.finalDate)),
        linha(
          'Etiqueta',
          [tag.serviceTag, tag.title].filter(Boolean).join(' - ')
        ),
        linha('Local', local),
      ];

      const blocoDescricao = `
        <div class="bloco">
          <div class="lbl">Descrição</div>
          <div class="html">${Sanitize.html(a.description)}</div>
        </div>
      `;

      const blocoRelato = ultimoRelato(reports);

      return `
        <div class="cols">
          <div class="col-esq">
            <div>${blocoCategorias.join('')}</div>
            <div>${blocoAtendimento.join('')}</div>
          </div>
          <div class="col-dir">
            ${blocoDescricao}
            ${blocoRelato}
          </div>
        </div>
      `;
    }

    function ultimoRelato(reports) {
      const r = (reports || []).find(
        (x) => x && x.private === false && x.description
      );

      if (!r) return '';

      return `<div class="bloco"><div class="lbl">Último relato</div>
        <div class="relato-info">Em ${esc(fmtData(r.beginningDate))} por ${esc(txt(r.person))}:</div>
        <div class="html">${Sanitize.html(r.description)}</div></div>`;
    }

    const TIPO = {
      1: 'Relato',
      3: 'Encaminhamento',
      4: 'Apropriação',
    };

    function painelHistorico(res) {
      if (!res.ok) {
        return aviso(
          'Não foi possível carregar o histórico: ' +
          (res.erro || 'erro desconhecido')
        );
      }

      const lista = (res.dados && res.dados.reports) || [];

      if (!lista.length) {
        return '<div class="vazio">Nenhum registro no histórico.</div>';
      }

      return lista
        .map((r) => {
          const tipo = TIPO[r.typeOperation] || 'Tipo ' + r.typeOperation;

          const periodo =
            `${fmtData(r.beginningDate, false)} de ${fmtHora(r.beginningDate)} à ${fmtHora(r.finalDate)}`;

          const origem = [txt(r.person), txt(r.team)]
            .filter(Boolean)
            .join(' · ');

          const destino = [
            txt(r.destinationPerson),
            txt(r.destinationTeam),
          ]
            .filter(Boolean)
            .join(' · ');

          const enc =
            r.progress >= 100
              ? '<span class="tag enc">ENCERRAMENTO</span>'
              : '';

          return `<div class="item">
            <div class="item-h"><span class="tag">${esc(r.id)} | ${esc(tipo)}</span><span>${esc(periodo)}</span>${enc}</div>
            <div class="item-h">${r.typeOperation === 3 ? `<span><b>De:</b> ${esc(origem)}</span><span><b>Para:</b> ${esc(destino)}</span>` : `<span>${esc(origem)}</span>`}</div>
            <div class="titulo-item">${esc(r.title)}</div>
            <div class="html">${Sanitize.html(r.description)}</div>
          </div>`;
        })
        .join('');
    }

    function painelPatrimoniosAlocados(res) {
      if (!res || !res.ok) {
        return aviso(
          'Não foi possível carregar os patrimônios alocados: ' +
          ((res && res.erro) || 'erro desconhecido')
        );
      }

      const d = res.dados || {};
      const itens = Array.isArray(d.data) ? d.data : [];

      if (!itens.length) {
        return '<div class="vazio">Nenhum patrimônio alocado encontrado nesta solicitação.</div>';
      }

      const linhas = itens.map((item) => {
        const pat = item.patrimony || {};
        const alocador = txt(item.personAllocator);
        const respRomaneio = item.patrimonyPackingList
          ? txt(item.patrimonyPackingList.responsible)
          : '';
        const remessa = formatarRemessa(item);
        const retorno = formatarRetorno(item);
        const devolvido = Boolean(item.returned || item.returnedDate);
        const statusHtml = devolvido
          ? '<span class="tag dev">DEVOLVIDO</span>'
          : '<span class="tag enc">ALOCADO</span>';

        return `<tr>
          <td>${celula(pat.code)}</td>
          <td>${celula(pat.title)}</td>
          <td>${celula(pat.serialNumber)}</td>
          <td>${celula(pat.mac)}</td>
          <td>${celula(alocador || respRomaneio)}</td>
          <td>${celula(remessa)}</td>
          <td>${celula(retorno)}</td>
          <td>${statusHtml}</td>
        </tr>`;
      }).join('');

      return `
        <div class="tabela-wrap">
          <table class="dados-tab">
            <thead>
              <tr>
                <th>Código</th>
                <th>Equipamento</th>
                <th>Serial</th>
                <th>MAC</th>
                <th>Alocado por</th>
                <th>Remessa</th>
                <th>Retorno</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${linhas}</tbody>
          </table>
        </div>
      `;
    }

    function painelConsumoInterno(res) {
      if (!res || !res.ok) {
        return aviso(
          'Não foi possível carregar os produtos de consumo interno: ' +
          ((res && res.erro) || 'erro desconhecido')
        );
      }

      const d = res.dados || {};
      const itens = Array.isArray(d.data) ? d.data : [];

      if (!itens.length) {
        return '<div class="vazio">Nenhum produto de consumo interno encontrado nesta solicitação.</div>';
      }

      const linhas = itens.map((item) => {
        const qtd = fmtQtd(item.allocatedAmount, item.firstUnitMeasureSymbol);
        const resp = txt(item.responsibleName || item.responsibleName2);
        const doc = item.invoiceNoteDocumentNumber != null
          ? String(item.invoiceNoteDocumentNumber)
          : '';

        return `<tr>
          <td>${celula(item.serviceProductCode)}</td>
          <td>${celula(item.serviceProductTitle)}</td>
          <td>${celula(qtd)}</td>
          <td>${celula(resp)}</td>
          <td>${celula(doc)}</td>
        </tr>`;
      }).join('');

      return `
        <div class="tabela-wrap">
          <table class="dados-tab">
            <thead>
              <tr>
                <th>Código</th>
                <th>Produto</th>
                <th>Quantidade</th>
                <th>Responsável</th>
                <th>Documento</th>
              </tr>
            </thead>
            <tbody>${linhas}</tbody>
          </table>
        </div>
      `;
    }

    function painelAnexos(res) {
      if (!res || !res.ok) {
        return aviso(
          'Não foi possível carregar os anexos: ' +
          ((res && res.erro) || 'erro desconhecido')
        );
      }

      const d = res.dados || {};
      const itens = Array.isArray(d.data) ? d.data : [];
      const total = d.totalRecords ?? itens.length;

      if (!itens.length) {
        return '<div class="vazio">Nenhum anexo encontrado nesta solicitação.</div>';
      }

      const origem = location.origin;
      const EXT_IMG = /\.(jpe?g|png|gif|webp|bmp|svg|avif)$/i;
      const mimePorExtensao = (nome) => {
        const ext = String(nome || '').split('.').pop().toLowerCase();
        return ({
          jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
          gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
          svg: 'image/svg+xml', avif: 'image/avif'
        })[ext] || 'application/octet-stream';
      };

      const cards = itens.map((f) => {
        const nome = txt(f.title) || txt(f.name) || ('Anexo ' + f.id);
        const mimeInformado = String(f.mimetype || '').trim().toLowerCase();
        const ehImagem =
          mimeInformado.startsWith('image/') ||
          EXT_IMG.test(String(f.name || '')) ||
          EXT_IMG.test(String(f.title || ''));
        const possuiArquivo = f.hasFile !== false;

        const dirLimpo = String(f.dir || '').replace(/\\/g, '/').trim();
        const nameLimpo = String(f.name || '').replace(/\\/g, '/').trim();
        const mimeArquivo = mimeInformado || mimePorExtensao(nameLimpo || nome);
        const referenciaFileView = Boolean(dirLimpo && nameLimpo);

        // Para imagens, usar o FileView autenticado; o caminho físico não é
        // uma URL pública de visualização confiável.
        const caminhoFisico = dirLimpo && nameLimpo
          ? (/^https?:\/\//i.test(dirLimpo)
              ? `${dirLimpo.replace(/\/+$/, '')}/${nameLimpo.replace(/^\/+/, '')}`
              : `${origem}/${dirLimpo.replace(/^\/+|\/+$/g, '')}/${nameLimpo.replace(/^\/+/, '')}`)
          : '';
        const chaveArquivo = String(f.name || f.id || '');
        const urlFallback = `${origem}/api/general/file/${encodeURIComponent(chaveArquivo)}`;
        const urlAnexo = caminhoFisico || urlFallback;

        const criado = f.created ? fmtData(f.created) : '';
        const autor = txt(f.createdByUser);
        const podeAmpliar = Boolean(ehImagem && possuiArquivo && referenciaFileView);

        const preview = podeAmpliar
          ? `<img
              hidden
              data-file-dir="${esc(dirLimpo)}"
              data-file-name="${esc(nameLimpo)}"
              data-file-mimetype="${esc(mimeArquivo)}"
              alt="${esc(nome)}"
            >
            <div class="anexo-sem-preview">Carregando pré-visualização…</div>
            <div class="anexo-overlay" aria-hidden="true">
              <div class="anexo-overlay-icone">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="15 3 21 3 21 9"></polyline>
                  <polyline points="9 21 3 21 3 15"></polyline>
                  <line x1="21" y1="3" x2="14" y2="10"></line>
                  <line x1="3" y1="21" x2="10" y2="14"></line>
                </svg>
              </div>
              <span class="anexo-overlay-texto">Ampliar imagem</span>
            </div>`
          : `<div class="anexo-sem-preview">
              ${!possuiArquivo ? 'Arquivo indisponível' : (ehImagem ? 'Pré-visualização indisponível' : 'Arquivo anexado')}
            </div>`;

        let acoes = '<div class="anexo-meta">O registro não possui arquivo disponível.</div>';
        if (possuiArquivo && podeAmpliar) {
          acoes = `
            <div class="anexo-acoes">
              <a href="#" data-anexo-abrir="true" title="Carregar o arquivo autenticado e abrir em nova aba">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                  <polyline points="15 3 21 3 21 9"></polyline>
                  <line x1="10" y1="14" x2="21" y2="3"></line>
                </svg>
                Abrir em nova aba
              </a>
            </div>
          `;
        } else if (possuiArquivo && ehImagem) {
          acoes = '<div class="anexo-meta">Não há referência suficiente para consultar esta imagem no FileView.</div>';
        } else if (possuiArquivo && urlAnexo) {
          acoes = `
            <div class="anexo-acoes">
              <a href="${esc(urlAnexo)}" target="_blank" rel="noopener noreferrer">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                  <polyline points="15 3 21 3 21 9"></polyline>
                  <line x1="10" y1="14" x2="21" y2="3"></line>
                </svg>
                Abrir em nova aba
              </a>
            </div>
          `;
        }

        const metaLinhas = [
          criado,
          autor ? 'Enviado por: ' + autor : '',
        ].filter(Boolean);

        return `
          <article class="anexo-card">
            <div class="anexo-preview${podeAmpliar ? ' tem-imagem' : ''}"${podeAmpliar ? ' role="button" tabindex="0" title="Clique para ampliar"' : ''}>
              ${preview}
            </div>
            <div class="anexo-info">
              ${metaLinhas.length ? `<div class="anexo-meta">${metaLinhas.map(esc).join('<br>')}</div>` : ''}
              ${acoes}
            </div>
          </article>
        `;
      }).join('');

      return `
        <div class="anexos-resumo">
          <span>${esc(total)} anexo(s) encontrado(s)</span>
          <span>Clique na imagem para ampliar na mesma aba</span>
        </div>
        <div class="anexos-grid">
          ${cards}
        </div>
      `;
    }

    const contarItens = (res) => {
      if (!res || !res.ok || !res.dados) return 0;
      if (Number.isFinite(Number(res.dados.totalRecords))) return Number(res.dados.totalRecords);
      return Array.isArray(res.dados.data) ? res.dados.data.length : 0;
    };

    function render({ dados }) {
      const {
        info,
        reports,
        allocatedPatrimonies,
        internalProducts,
        attachments
      } = dados;

      const lista =
        reports.ok && reports.dados
          ? reports.dados.reports
          : [];

      const nHist = lista ? lista.length : 0;
      const nPatrimonios = contarItens(allocatedPatrimonies);
      const nConsumo = contarItens(internalProducts);

      const nAnexos =
        attachments && attachments.ok && attachments.dados
          ? (
              attachments.dados.totalRecords ??
              ((attachments.dados.data || []).length)
            )
          : 0;

      return `<!doctype html>
      <html lang="pt-BR">
      <head>
        <meta charset="utf-8">
        <style>${CSS}</style>
      </head>

      <body>
        <div class="wrap">

          <input type="radio" name="aba" id="t1" checked>
          <input type="radio" name="aba" id="t2">
          <input type="radio" name="aba" id="t3">
          <input type="radio" name="aba" id="t4">
          <input type="radio" name="aba" id="t5">

          <div class="tabs">
            <label for="t1">Visão geral</label>
            <label for="t2">Histórico (${nHist})</label>
            <label for="t3">Patrimônios Alocados (${nPatrimonios})</label>
            <label for="t4">Produtos - Consumo Interno (${nConsumo})</label>
            <label for="t5">Anexos (${nAnexos})</label>
          </div>

          <div class="paineis">

            <section class="painel" id="p1">
              ${painelGeral(info, reports.ok ? lista : [])}
            </section>

            <section class="painel" id="p2">
              ${painelHistorico(reports)}
            </section>

            <section class="painel" id="p3">
              ${painelPatrimoniosAlocados(allocatedPatrimonies)}
            </section>

            <section class="painel" id="p4">
              ${painelConsumoInterno(internalProducts)}
            </section>

            <section class="painel" id="p5">
              ${painelAnexos(attachments)}
            </section>

          </div>
        </div>
      </body>
      </html>`;
    }

    return { render };
  })();

  /* ======================================================================
   * 11. INTERFACE: estilo, toast, modal com iFrame e lightbox de imagens
   * ==================================================================== */
  const UI = (() => {
    const CSS = `
      #${IDS.modal}{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.45);font-family:Roboto,Arial,sans-serif}
      #${IDS.modal}.tm-po-interagindo{user-select:none;-webkit-user-select:none}
      #${IDS.modal}.tm-po-arrastando{cursor:grabbing}
      #${IDS.modal} .tm-po-caixa{position:relative;width:min(75vw,100%);height:min(90vh,900px);min-width:420px;min-height:280px;max-width:100%;max-height:100%;display:flex;flex-direction:column;background:#fff;border-radius:6px;overflow:hidden;box-shadow:0 11px 15px -7px rgba(0,0,0,.2),0 24px 38px 3px rgba(0,0,0,.14),0 9px 46px 8px rgba(0,0,0,.12);will-change:transform}
      #${IDS.modal} .tm-po-topo{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid rgba(0,0,0,.12);cursor:grab;touch-action:none}
      #${IDS.modal}.tm-po-arrastando .tm-po-topo{cursor:grabbing}
      #${IDS.modal} .tm-po-titulo{margin:0;font-size:16px;font-weight:500;color:rgba(0,0,0,.87);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #${IDS.modal} .tm-po-fechar{width:32px;height:32px;border:0;border-radius:50%;background:transparent;color:rgba(0,0,0,.54);font-size:22px;line-height:1;cursor:pointer;flex-shrink:0}
      #${IDS.modal} .tm-po-fechar:hover{background:rgba(0,0,0,.06)}
      #${IDS.modal} .tm-po-corpo{position:relative;flex:1;min-height:0}
      #${IDS.modal}.tm-po-interagindo iframe{pointer-events:none}
      #${IDS.modal} iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
      #${IDS.modal} .tm-po-alca{position:absolute;z-index:5;touch-action:none}
      #${IDS.modal} .tm-po-alca-n{top:0;left:8px;right:8px;height:6px;cursor:ns-resize}
      #${IDS.modal} .tm-po-alca-s{bottom:0;left:8px;right:8px;height:6px;cursor:ns-resize}
      #${IDS.modal} .tm-po-alca-e{top:8px;right:0;bottom:8px;width:6px;cursor:ew-resize}
      #${IDS.modal} .tm-po-alca-w{top:8px;left:0;bottom:8px;width:6px;cursor:ew-resize}
      #${IDS.modal} .tm-po-alca-nw{top:0;left:0;width:12px;height:12px;cursor:nwse-resize;z-index:6}
      #${IDS.modal} .tm-po-alca-ne{top:0;right:0;width:12px;height:12px;cursor:nesw-resize;z-index:6}
      #${IDS.modal} .tm-po-alca-sw{bottom:0;left:0;width:12px;height:12px;cursor:nesw-resize;z-index:6}
      #${IDS.modal} .tm-po-alca-se{bottom:0;right:0;width:12px;height:12px;cursor:nwse-resize;z-index:6}
      #${IDS.modal} .tm-po-centro{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;color:#455a64;font-size:14px}
      #${IDS.modal} .tm-po-spinner{width:36px;height:36px;border:3px solid #cfd8dc;border-top-color:#1976d2;border-radius:50%;animation:tm-po-gira .8s linear infinite}
      @keyframes tm-po-gira{to{transform:rotate(360deg)}}
      #${IDS.modal} .tm-po-erro{align-items:stretch;justify-content:flex-start;text-align:left;overflow:auto}
      #${IDS.modal} .tm-po-erro h3{margin:0;font-size:15px;color:#c62828}
      #${IDS.modal} .tm-po-erro pre{margin:0;padding:10px;background:#f5f7f8;border-radius:4px;font-size:12px;white-space:pre-wrap;word-break:break-word;max-height:40vh;overflow:auto}
      #${IDS.modal} .tm-po-acoes{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
      #${IDS.modal} .tm-po-btn{min-height:34px;padding:0 14px;border:1px solid #1976d2;border-radius:4px;background:#fff;color:#1976d2;font:500 13px Roboto,Arial,sans-serif;cursor:pointer}
      #${IDS.modal} .tm-po-btn:hover{background:rgba(25,118,210,.06)}
      #${IDS.modal} .tm-po-nota{font-size:12px;color:#78909c}
      #${IDS.lightbox}{position:fixed;inset:0;z-index:2147483005;display:flex;flex-direction:column;background:rgba(15,20,26,.92);font-family:Roboto,Arial,sans-serif;color:#fff;user-select:none;outline:none}
      #${IDS.lightbox} .tm-po-lb-topo{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:rgba(0,0,0,.45);border-bottom:1px solid rgba(255,255,255,.12);z-index:2}
      #${IDS.lightbox} .tm-po-lb-titulo{margin:0;font-size:14px;font-weight:500;color:#eceff1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #${IDS.lightbox} .tm-po-lb-controles{display:flex;align-items:center;gap:6px;flex-shrink:0}
      #${IDS.lightbox} .tm-po-lb-btn{height:34px;min-width:34px;padding:0 10px;border:1px solid rgba(255,255,255,.22);border-radius:4px;background:rgba(255,255,255,.08);color:#fff;font:500 13px Roboto,Arial,sans-serif;display:inline-flex;align-items:center;justify-content:center;gap:5px;cursor:pointer;transition:background .15s,border-color .15s}
      #${IDS.lightbox} .tm-po-lb-btn:hover{background:rgba(255,255,255,.2);border-color:rgba(255,255,255,.45)}
      #${IDS.lightbox} .tm-po-lb-btn.fechar{border-color:rgba(239,83,80,.55);background:rgba(211,47,47,.32);margin-left:4px;font-size:18px;padding:0 11px}
      #${IDS.lightbox} .tm-po-lb-btn.fechar:hover{background:rgba(211,47,47,.75);border-color:#ef5350}
      #${IDS.lightbox} .tm-po-lb-sep{width:1px;height:20px;background:rgba(255,255,255,.18);margin:0 2px}
      #${IDS.lightbox} .tm-po-lb-palco{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:16px}
      #${IDS.lightbox} .tm-po-lb-palco img{max-width:90vw;max-height:calc(100vh - 96px);object-fit:contain;border-radius:3px;box-shadow:0 8px 32px rgba(0,0,0,.55);transform-origin:center center;transition:transform .15s ease-out;cursor:grab}
      #${IDS.lightbox} .tm-po-lb-palco img.arrastando{transition:none;cursor:grabbing}
      #${IDS.lightbox} .tm-po-lb-dica{position:absolute;bottom:12px;left:50%;transform:translateX(-50%);padding:4px 12px;border-radius:12px;background:rgba(0,0,0,.55);color:rgba(255,255,255,.78);font-size:11px;pointer-events:none;white-space:nowrap}
      #${IDS.toast}{position:fixed;right:24px;bottom:24px;z-index:2147483001;max-width:420px;padding:12px 16px;border-radius:6px;background:#323232;color:#fff;font:14px Roboto,Arial,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.3)}
    `;

    function injetarEstilo() {
      if (document.getElementById(IDS.estilo)) return;

      const s = document.createElement('style');
      s.id = IDS.estilo;
      s.textContent = CSS;

      (document.head || document.documentElement).appendChild(s);
    }

    function toast(msg) {
      const antigo = document.getElementById(IDS.toast);

      if (antigo) antigo.remove();

      const t = document.createElement('div');
      t.id = IDS.toast;
      t.textContent = msg;

      document.body.appendChild(t);

      setTimeout(() => t.remove(), 5000);
    }

    function copiar(texto) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(texto);
      }

      const ta = document.createElement('textarea');
      ta.value = texto;

      document.body.appendChild(ta);
      ta.select();

      document.execCommand('copy');
      ta.remove();

      return Promise.resolve();
    }

    const el = (tag, cls, texto) => {
      const e = document.createElement(tag);

      if (cls) e.className = cls;
      if (texto != null) e.textContent = texto;

      return e;
    };

    function fecharLightbox() {
      const lb = document.getElementById(IDS.lightbox);
      if (lb && typeof lb.__fechar === 'function') {
        lb.__fechar();
      } else if (lb) {
        lb.remove();
      }
    }

    function abrirLightbox({ src, titulo }) {
      fecharLightbox();
      injetarEstilo();

      const raiz = el('div');
      raiz.id = IDS.lightbox;
      raiz.tabIndex = -1;

      const topo = el('div', 'tm-po-lb-topo');
      const h = el('h3', 'tm-po-lb-titulo', titulo || 'Visualização de imagem');
      const controles = el('div', 'tm-po-lb-controles');

      const criarBtn = (svgHtml, rotulo, title, cls = '') => {
        const b = el('button', 'tm-po-lb-btn' + (cls ? ' ' + cls : ''));
        b.type = 'button';
        b.title = title;
        if (svgHtml) b.innerHTML = svgHtml;
        if (rotulo) b.append(document.createTextNode(rotulo));
        return b;
      };

      const btnZoomOut = criarBtn(
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>',
        '',
        'Diminuir zoom (Scroll para baixo)'
      );

      const btnReset = criarBtn('', '100%', 'Redefinir zoom e rotação');

      const btnZoomIn = criarBtn(
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="11" y1="8" x2="11" y2="14"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>',
        '',
        'Aumentar zoom (Scroll para cima)'
      );

      const btnGirarEsq = criarBtn(
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"></polyline><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path></svg>',
        '',
        'Girar 90° à esquerda'
      );

      const btnGirarDir = criarBtn(
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>',
        '',
        'Girar 90° à direita'
      );

      const btnFechar = criarBtn('', '×', 'Fechar e voltar ao protocolo (Esc)', 'fechar');

      controles.append(
        btnZoomOut,
        btnReset,
        btnZoomIn,
        el('span', 'tm-po-lb-sep'),
        btnGirarEsq,
        btnGirarDir,
        el('span', 'tm-po-lb-sep'),
        btnFechar
      );

      topo.append(h, controles);

      const palco = el('div', 'tm-po-lb-palco');
      const img = document.createElement('img');
      img.src = src;
      img.alt = titulo || 'Anexo';
      img.draggable = false;

      const dica = el(
        'div',
        'tm-po-lb-dica',
        'Scroll do mouse para zoom · Arraste para mover · Clique fora ou Esc para voltar'
      );

      palco.append(img, dica);
      raiz.append(topo, palco);

      let zoom = 1;
      let rotacao = 0;
      let panX = 0;
      let panY = 0;
      let arrastando = false;
      let moveu = false;
      let inicioX = 0;
      let inicioY = 0;

      const aplicarTransform = () => {
        img.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom}) rotate(${rotacao}deg)`;
        btnReset.textContent = `${Math.round(zoom * 100)}%`;
      };

      const alterarZoom = (delta) => {
        const novo = Math.min(6, Math.max(0.25, Number((zoom + delta).toFixed(2))));
        zoom = novo;
        if (zoom <= 1) {
          panX = 0;
          panY = 0;
        }
        aplicarTransform();
      };

      const resetar = () => {
        zoom = 1;
        rotacao = 0;
        panX = 0;
        panY = 0;
        aplicarTransform();
      };

      btnZoomIn.addEventListener('click', () => alterarZoom(0.25));
      btnZoomOut.addEventListener('click', () => alterarZoom(-0.25));
      btnReset.addEventListener('click', resetar);
      btnGirarEsq.addEventListener('click', () => {
        rotacao -= 90;
        aplicarTransform();
      });
      btnGirarDir.addEventListener('click', () => {
        rotacao += 90;
        aplicarTransform();
      });

      palco.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          e.stopPropagation();
          alterarZoom(e.deltaY < 0 ? 0.15 : -0.15);
        },
        { passive: false }
      );

      img.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        if (zoom !== 1) {
          zoom = 1;
          panX = 0;
          panY = 0;
        } else {
          zoom = 2;
        }
        aplicarTransform();
      });

      img.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        arrastando = true;
        moveu = false;
        inicioX = e.clientX - panX;
        inicioY = e.clientY - panY;
        img.classList.add('arrastando');
      });

      const aoMover = (e) => {
        if (!arrastando) return;
        moveu = true;
        panX = e.clientX - inicioX;
        panY = e.clientY - inicioY;
        aplicarTransform();
      };

      const aoSoltar = () => {
        if (!arrastando) return;
        arrastando = false;
        img.classList.remove('arrastando');
      };

      const fechar = () => {
        document.removeEventListener('keydown', aoTeclar, true);
        window.removeEventListener('mousemove', aoMover);
        window.removeEventListener('mouseup', aoSoltar);
        raiz.remove();
      };

      raiz.__fechar = fechar;

      const aoTeclar = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          fechar();
        } else if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          alterarZoom(0.25);
        } else if (e.key === '-') {
          e.preventDefault();
          alterarZoom(-0.25);
        } else if (e.key === '0') {
          e.preventDefault();
          resetar();
        }
      };

      btnFechar.addEventListener('click', fechar);

      palco.addEventListener('click', (e) => {
        if (e.target === palco && !moveu) fechar();
        moveu = false;
      });

      window.addEventListener('mousemove', aoMover);
      window.addEventListener('mouseup', aoSoltar);
      document.addEventListener('keydown', aoTeclar, true);

      document.body.appendChild(raiz);
      raiz.focus();
    }

    function abrirModal(titulo) {
      fecharModal();
      injetarEstilo();

      const raiz = el('div');
      raiz.id = IDS.modal;

      const caixa = el('div', 'tm-po-caixa');
      const topo = el('div', 'tm-po-topo');

      const h = el('h2', 'tm-po-titulo', titulo);
      const x = el('button', 'tm-po-fechar', '×');

      x.type = 'button';
      x.title = 'Fechar';

      topo.append(h, x);

      const corpo = el('div', 'tm-po-corpo');

      const direcoesAlca = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
      const alcas = direcoesAlca.map((dir) => {
        const a = el('div', `tm-po-alca tm-po-alca-${dir}`);
        a.dataset.dir = dir;
        return a;
      });

      caixa.append(topo, corpo, ...alcas);
      raiz.appendChild(caixa);

      let aberto = true;
      const blobUrls = [];
      const arquivosEmCache = new Map();
      let dx = 0;
      let dy = 0;
      let larguraAtual = null;
      let alturaAtual = null;
      let arrastandoCaixa = false;
      let redimensionandoCaixa = false;
      let dirResize = '';
      let moveuCaixa = false;
      let startX = 0;
      let startY = 0;
      let startW = 0;
      let startH = 0;
      let startDx = 0;
      let startDy = 0;
      let rafId = null;

      const aplicarGeometriaCaixa = () => {
        rafId = null;
        if (!aberto) return;
        caixa.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        if (larguraAtual != null) {
          caixa.style.width = `${larguraAtual}px`;
        }
        if (alturaAtual != null) {
          caixa.style.height = `${alturaAtual}px`;
        }
      };

      const limitarDeslocamento = (nx, ny, w = null, hPx = null) => {
        const rect = caixa.getBoundingClientRect();
        const larguraEfetiva = w != null ? w : rect.width;
        const alturaEfetiva = hPx != null ? hPx : rect.height;
        const margem = 12;
        const maxX = Math.max(0, (window.innerWidth - larguraEfetiva) / 2 - margem);
        const minX = -maxX;
        const maxY = Math.max(0, (window.innerHeight - alturaEfetiva) / 2 - margem);
        const minY = -maxY;

        return {
          x: Math.min(maxX, Math.max(minX, nx)),
          y: Math.min(maxY, Math.max(minY, ny)),
        };
      };

      const aoMoverPonteiros = (e) => {
        if (!aberto) return;

        if (arrastandoCaixa) {
          const deltaX = e.clientX - startX;
          const deltaY = e.clientY - startY;
          if (Math.abs(deltaX) > 2 || Math.abs(deltaY) > 2) {
            moveuCaixa = true;
          }
          const limitado = limitarDeslocamento(dx + deltaX, dy + deltaY);
          dx = limitado.x;
          dy = limitado.y;
          startX = e.clientX;
          startY = e.clientY;
          if (!rafId) {
            rafId = requestAnimationFrame(aplicarGeometriaCaixa);
          }
          return;
        }

        if (redimensionandoCaixa) {
          const deltaX = e.clientX - startX;
          const deltaY = e.clientY - startY;
          if (Math.abs(deltaX) > 1 || Math.abs(deltaY) > 1) {
            moveuCaixa = true;
          }

          const minW = Math.min(420, Math.max(240, window.innerWidth - 48));
          const minH = Math.min(280, Math.max(180, window.innerHeight - 48));
          const maxW = Math.max(minW, window.innerWidth - 48);
          const maxH = Math.max(minH, window.innerHeight - 48);

          let novoW = startW;
          let novoH = startH;
          let novoDx = startDx;
          let novoDy = startDy;

          if (dirResize.includes('e')) {
            novoW = Math.min(maxW, Math.max(minW, startW + deltaX));
            novoDx = startDx + (novoW - startW) / 2;
          }

          if (dirResize.includes('w')) {
            novoW = Math.min(maxW, Math.max(minW, startW - deltaX));
            novoDx = startDx - (novoW - startW) / 2;
          }

          if (dirResize.includes('s')) {
            novoH = Math.min(maxH, Math.max(minH, startH + deltaY));
            novoDy = startDy + (novoH - startH) / 2;
          }

          if (dirResize.includes('n')) {
            novoH = Math.min(maxH, Math.max(minH, startH - deltaY));
            novoDy = startDy - (novoH - startH) / 2;
          }

          const limitado = limitarDeslocamento(novoDx, novoDy, novoW, novoH);
          larguraAtual = novoW;
          alturaAtual = novoH;
          dx = limitado.x;
          dy = limitado.y;

          if (!rafId) {
            rafId = requestAnimationFrame(aplicarGeometriaCaixa);
          }
        }
      };

      const pararInteracaoPonteiros = () => {
        if (!arrastandoCaixa && !redimensionandoCaixa) return;
        arrastandoCaixa = false;
        redimensionandoCaixa = false;
        dirResize = '';
        raiz.classList.remove('tm-po-arrastando', 'tm-po-interagindo');
        window.removeEventListener('mousemove', aoMoverPonteiros, true);
        window.removeEventListener('mouseup', pararInteracaoPonteiros, true);
        window.removeEventListener('blur', pararInteracaoPonteiros);
        if (rafId) {
          cancelAnimationFrame(rafId);
          aplicarGeometriaCaixa();
        }
      };

      topo.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('.tm-po-fechar')) return;
        arrastandoCaixa = true;
        redimensionandoCaixa = false;
        moveuCaixa = false;
        startX = e.clientX;
        startY = e.clientY;
        raiz.classList.add('tm-po-arrastando', 'tm-po-interagindo');
        window.addEventListener('mousemove', aoMoverPonteiros, true);
        window.addEventListener('mouseup', pararInteracaoPonteiros, true);
        window.addEventListener('blur', pararInteracaoPonteiros);
      });

      alcas.forEach((alca) => {
        alca.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = caixa.getBoundingClientRect();
          redimensionandoCaixa = true;
          arrastandoCaixa = false;
          dirResize = alca.dataset.dir || '';
          moveuCaixa = false;
          startX = e.clientX;
          startY = e.clientY;
          startW = rect.width;
          startH = rect.height;
          startDx = dx;
          startDy = dy;
          raiz.classList.add('tm-po-interagindo');
          window.addEventListener('mousemove', aoMoverPonteiros, true);
          window.addEventListener('mouseup', pararInteracaoPonteiros, true);
          window.addEventListener('blur', pararInteracaoPonteiros);
        });
      });

      const fechar = () => {
        aberto = false;
        pararInteracaoPonteiros();
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        fecharLightbox();
        document.removeEventListener('keydown', aoTeclar, true);
        blobUrls.forEach((u) => {
          try {
            URL.revokeObjectURL(u);
          } catch (_) {}
        });
        arquivosEmCache.clear();
        raiz.remove();
      };

      const aoTeclar = (e) => {
        if (e.key === 'Escape') {
          if (document.getElementById(IDS.lightbox)) return;
          e.stopPropagation();
          fechar();
        }
      };

      x.addEventListener('click', fechar);

      raiz.addEventListener('mousedown', (e) => {
        if (e.target === raiz && !moveuCaixa) fechar();
        moveuCaixa = false;
      });

      document.addEventListener('keydown', aoTeclar, true);
      document.body.appendChild(raiz);

      let msgStatus = null;

      const limpar = () => {
        corpo.textContent = '';
        msgStatus = null;
      };

      function dataUriParaBlob(dataUri) {
        const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(dataUri || ''));
        if (!m) {
          throw new ErroFluxo(
            'FILEVIEW_RESPOSTA_INVALIDA',
            'A API FileView não retornou uma imagem em formato data URI.'
          );
        }

        const binario = atob(m[2].replace(/\s/g, ''));
        const bytes = new Uint8Array(binario.length);
        for (let i = 0; i < binario.length; i++) {
          bytes[i] = binario.charCodeAt(i);
        }
        return new Blob([bytes], { type: m[1].toLowerCase() });
      }

      function obterArquivoAnexo(img) {
        const dir = String(img.dataset.fileDir || '').trim();
        const name = String(img.dataset.fileName || '').trim();
        const mimetype = String(img.dataset.fileMimetype || 'application/octet-stream').trim();

        if (!dir || !name) {
          return Promise.reject(new ErroFluxo(
            'ANEXO_SEM_REFERENCIA',
            'O anexo não contém diretório e nome para consulta no FileView.'
          ));
        }

        const chave = JSON.stringify([dir, name, mimetype]);
        if (arquivosEmCache.has(chave)) return arquivosEmCache.get(chave);

        const requisicao = (async () => {
          // Endpoint observado no DevTools. Api.get acrescenta o token Bearer,
          // tenta os tokens válidos disponíveis e trata respostas HTTP 401/403.
          const resposta = await Api.get('Common/FileView/GetFileView', {
            dir,
            name,
            mimetype,
          });

          if (!aberto) return null;

          const dataUri = resposta && resposta.response;
          const blob = dataUriParaBlob(dataUri);
          if (!blob.size) {
            throw new ErroFluxo('ANEXO_VAZIO', 'A API FileView retornou um arquivo vazio.');
          }

          const blobUrl = URL.createObjectURL(blob);
          blobUrls.push(blobUrl);
          return { blobUrl, dataUri, mime: blob.type };
        })();

        arquivosEmCache.set(chave, requisicao);
        requisicao.catch(() => {
          if (arquivosEmCache.get(chave) === requisicao) {
            arquivosEmCache.delete(chave);
          }
        });
        return requisicao;
      }

      function carregarMiniaturaFallback(img) {
        if (!nativeFetch || !aberto || !img) return Promise.resolve(null);
        if (img.__fallbackPromise) return img.__fallbackPromise;

        const tentativa = (async () => {
          const arquivo = await obterArquivoAnexo(img);
          if (!aberto || !img.isConnected) return null;

          img.src = arquivo.blobUrl;
          img.hidden = false;
          img.dataset.loaded = 'true';

          const preview = img.closest('.anexo-preview');
          const placeholder = preview && preview.querySelector('.anexo-sem-preview');
          if (placeholder) placeholder.remove();

          return arquivo;
        })();

        img.__fallbackPromise = tentativa.catch((erro) => {
          img.__fallbackPromise = null;
          if (aberto && img.isConnected) {
            const preview = img.closest('.anexo-preview');
            const placeholder = preview && preview.querySelector('.anexo-sem-preview');
            if (placeholder) placeholder.textContent = 'Pré-visualização indisponível';
            log('Falha ao carregar anexo pelo FileView:', erro && erro.message ? erro.message : erro);
          }
          return null;
        });

        return img.__fallbackPromise;
      }

      async function abrirAnexoEmNovaAba(img) {
        // Abrir a janela antes do await mantém a ação vinculada ao clique do usuário,
        // evitando que o bloqueador de pop-ups descarte a nova aba.
        const novaAba = window.open('about:blank', '_blank');
        if (!novaAba) return;

        const arquivo = await carregarMiniaturaFallback(img);
        if (!arquivo || novaAba.closed) {
          if (!novaAba.closed) novaAba.close();
          return;
        }

        try {
          const doc = novaAba.document;
          doc.title = img.alt || 'Anexo';
          doc.documentElement.style.background = '#202124';
          doc.body.style.cssText = 'margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#202124;';

          const imagem = doc.createElement('img');
          imagem.src = arquivo.dataUri;
          imagem.alt = img.alt || 'Anexo';
          imagem.style.cssText = 'max-width:100%;max-height:100vh;object-fit:contain;';
          doc.body.replaceChildren(imagem);

          // A nova aba recebe os bytes como data URI e não depende do ciclo de vida
          // do Blob URL, que é revogado quando o modal do protocolo é fechado.
          novaAba.opener = null;
        } catch (erro) {
          try { novaAba.close(); } catch (_) {}
          log('Não foi possível abrir o anexo em nova aba:', erro && erro.message ? erro.message : erro);
        }
      }

      return {
        aberto: () => aberto && document.body.contains(raiz),

        fechar,

        setTitulo(novoTitulo) {
          if (novoTitulo) h.textContent = novoTitulo;
        },

        status(msg) {
          if (!msgStatus) {
            limpar();

            const c = el('div', 'tm-po-centro');

            c.append(el('div', 'tm-po-spinner'));

            msgStatus = el('div', null, msg);

            c.append(msgStatus);
            corpo.append(c);
          } else {
            msgStatus.textContent = msg;
          }
        },

        mostrarDocumento(html) {
          limpar();

          const f = document.createElement('iframe');
          f.title = h.textContent || titulo;

          f.setAttribute(
            'sandbox',
            'allow-same-origin allow-popups allow-popups-to-escape-sandbox'
          );

          const docsPreparados = new WeakSet();

          const abrirFotoDoBox = async (box) => {
            if (!box) return;
            const img = box.querySelector('img[data-file-dir][data-file-name]');
            if (!img) return;

            const arquivo = await carregarMiniaturaFallback(img);
            if (!arquivo || !aberto || !img.isConnected) return;

            const src = img.currentSrc || img.src;
            if (!src) return;
            abrirLightbox({
              src,
              titulo: img.alt || 'Anexo',
            });
          };

          const verificarImagens = (doc) => {
            doc.querySelectorAll('img[data-file-dir][data-file-name]').forEach((img) => {
              if (!img.dataset.loaded && !img.__fallbackPromise) {
                carregarMiniaturaFallback(img);
              }
            });
          };

          const prepararDocumento = () => {
            try {
              const doc = f.contentDocument;
              if (!doc || !doc.body || !doc.querySelector('.wrap')) return false;

              if (!docsPreparados.has(doc)) {
                docsPreparados.add(doc);

                doc.addEventListener('mousedown', (e) => {
                  const box = e.target && e.target.closest && e.target.closest('.anexo-preview.tem-imagem');
                  if (box) e.preventDefault();
                });

                doc.addEventListener('click', (e) => {
                  const link = e.target && e.target.closest && e.target.closest('[data-anexo-abrir]');
                  if (link) {
                    e.preventDefault();
                    const card = link.closest('.anexo-card');
                    const img = card && card.querySelector('img[data-file-dir][data-file-name]');
                    if (img) abrirAnexoEmNovaAba(img);
                    return;
                  }

                  const box = e.target && e.target.closest && e.target.closest('.anexo-preview.tem-imagem');
                  if (box) abrirFotoDoBox(box);
                });

                doc.addEventListener('keydown', (e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  const box = e.target && e.target.closest && e.target.closest('.anexo-preview.tem-imagem');
                  if (box) {
                    e.preventDefault();
                    abrirFotoDoBox(box);
                  }
                });

                try {
                  f.focus();
                } catch (_) {}
              }

              verificarImagens(doc);
              return true;
            } catch (_) {
              return false;
            }
          };

          f.addEventListener('load', prepararDocumento);

          f.srcdoc = html;
          corpo.appendChild(f);

          const aguardarDom = (tentativas = 0) => {
            if (!aberto) return;
            if (prepararDocumento()) return;

            try {
              const doc = f.contentDocument;
              if (doc && doc.querySelector('.wrap') && doc.readyState === 'loading') {
                doc.addEventListener('DOMContentLoaded', prepararDocumento, { once: true });
                return;
              }
            } catch (_) {}

            if (tentativas < 60) {
              requestAnimationFrame(() => aguardarDom(tentativas + 1));
            }
          };

          aguardarDom();
        },

        mostrarErro({ titulo: t, mensagem, detalhes, acoes }) {
          limpar();

          const c = el('div', 'tm-po-centro tm-po-erro');

          c.append(
            el('h3', null, t),
            el('div', null, mensagem)
          );

          if (detalhes) {
            c.append(el('pre', null, detalhes));
          }

          const barra = el('div', 'tm-po-acoes');

          (acoes || []).forEach((a) => {
            const b = el('button', 'tm-po-btn', a.rotulo);

            b.type = 'button';
            b.addEventListener('click', a.executar);

            barra.append(b);

            if (a.nota) {
              barra.append(el('span', 'tm-po-nota', a.nota));
            }
          });

          c.append(barra);
          corpo.append(c);
        },
      };
    }

    function fecharModal() {
      fecharLightbox();
      const m = document.getElementById(IDS.modal);

      if (m) m.remove();
    }

    return {
      injetarEstilo,
      toast,
      copiar,
      abrirModal,
    };
  })();

  /* ======================================================================
   * 12. FLUXO DO CLIQUE
   * ==================================================================== */
  const urlTelaProtocolo = (p) => {
    let L = location;

    try {
      L = window.top.location;
    } catch (_) {}

    return `${L.origin}${L.pathname}#/customer-attendance/${p}`;
  };

  async function aoClicar(ev) {
    ev.preventDefault();
    ev.stopPropagation();

    if (document.getElementById(IDS.modal)) return;

    const achado = OriginalProtocol.ler();

    if (!achado) {
      UI.toast(
        'Não encontrei "--- Solicitação Original --- Protocolo N" no card "Demanda do Cliente".'
      );
      return;
    }

    const { protocolo } = achado;

    const modal = UI.abrirModal(`Protocolo ${protocolo}`);

    const passos = [
      `Protocolo ${protocolo} lido de: ${achado.origem}`,
    ];

    const passo = (m) => {
      passos.push(m);
      log(m);
    };

    try {
      modal.status('Localizando o protocolo original…');

      const resolvido = await Resolver.resolver(protocolo, passo);

      if (!modal.aberto()) return;

      if (!resolvido) {
        throw new ErroFluxo(
          'NAO_RESOLVIDO',
          `Não consegui descobrir a atividade (assignmentId) do protocolo ${protocolo}. A API de visão geral trabalha com assignmentId, e esta página não mostrou nenhum endpoint que converta protocolo em atividade.`
        );
      }

      const tituloProtocolo =
        (resolvido.info && resolvido.info.assignment && resolvido.info.assignment.title) ||
        `Protocolo ${protocolo}`;
      modal.setTitulo(tituloProtocolo);

      modal.status(
        'Carregando informações, histórico, patrimônios e anexos…'
      );

      const dados = await Overview.carregar(resolvido);

      if (!modal.aberto()) return;

      modal.mostrarDocumento(
        Renderer.render({
          protocolo,
          assignmentId: resolvido.assignmentId,
          via: resolvido.via,
          dados,
        })
      );
    } catch (e) {
      log('Falha:', e);

      if (!modal.aberto()) return;

      const diag = diagnostico(protocolo, passos, e);

      modal.mostrarErro({
        titulo: 'Não foi possível exibir o protocolo original',
        mensagem: (e && e.message) || String(e),
        detalhes: passos.join('\n'),

        acoes: [
          {
            rotulo: 'Copiar diagnóstico',
            executar: () => UI.copiar(JSON.stringify(diag, null, 2)),
          },

          {
            rotulo: 'Abrir a tela do protocolo em nova aba',

            executar: () =>
              window.open(
                urlTelaProtocolo(protocolo),
                '_blank',
                'noopener'
              ),

            nota: 'A tela de atendimento pode registrar apropriação/início de atendimento.',
          },
        ],
      });
    }
  }

  function diagnostico(protocolo, passos, erro) {
    return {
      script: CONFIG.VERSAO,
      pagina: location.pathname + location.hash,
      origemApi: Net.origemApi(),
      protocolo,

      erro: erro && {
        codigo: erro.codigo,
        mensagem: erro.message,
      },

      tokenCapturadoNaRede: Net.tokensCapturados().length > 0,
      tokensNoStorage: Auth.doStorage().length,

      endpointsAprendidos: Net.formasAprendidas().map((f) => f.exemplo),

      requisicoesObservadas: Net.requisicoesObservadas(),

      assignmentIdsObservados: Net.idsObservados(),

      idDaRotaAtual: Net.protocoloAtual(),

      passos,
    };
  }

  /* ======================================================================
   * 13. BOOTSTRAP: injeta/remove o botão conforme a página
   * ==================================================================== */
  function categoriaEhAlvo() {
    const alvo = norm(CONFIG.CATEGORIA_ALVO);

    return Array.from(
      document.querySelectorAll('input[id="serviceCategoryId1"]')
    ).some((i) => norm(i.value) === alvo);
  }

  function acharBarraDeBotoes() {
    const rot = (b) => norm(b.textContent);

    const cancelares = Array.from(
      document.querySelectorAll('button')
    ).filter(
      (b) =>
        rot(b) === 'cancelar' &&
        !b.closest('#' + IDS.modal)
    );

    for (const cancelar of cancelares) {
      let ref = cancelar;

      for (let i = 0; i < 4 && ref.parentElement; i++) {
        const barra = ref.parentElement;

        const rotulos = Array.from(
          barra.querySelectorAll('button')
        ).map(rot);

        if (
          rotulos.includes('voltar') &&
          rotulos.includes('avancar')
        ) {
          return {
            barra,
            ref,
          };
        }

        ref = barra;
      }
    }

    return null;
  }

  function criarBotao() {
    const b = document.createElement('button');

    b.id = IDS.botao;
    b.type = 'button';

    b.className =
      'MuiButtonBase-root MuiButton-root MuiButton-outlined MuiButton-outlinedPrimary';

    b.style.marginRight = '8px';

    b.title =
      'Abre, em um iFrame, a visão geral do protocolo citado em "Solicitação Original"';

    const span = document.createElement('span');

    span.className = 'MuiButton-label';
    span.textContent = CONFIG.BOTAO_TEXTO;

    b.appendChild(span);

    b.addEventListener('click', aoClicar);

    return b;
  }

  function sincronizar() {
    try {
      const existente = document.getElementById(IDS.botao);

      const alvo = categoriaEhAlvo()
        ? acharBarraDeBotoes()
        : null;

      if (!alvo) {
        if (existente) existente.remove();
        return;
      }

      const { barra, ref } = alvo;

      if (
        existente &&
        existente.parentElement === barra &&
        existente.nextElementSibling === ref
      ) {
        return;
      }

      if (existente) existente.remove();

      barra.insertBefore(criarBotao(), ref);
    } catch (e) {
      log('sincronizar:', e);
    }
  }

  function estado() {
    const input = document.querySelector(
      'input[id="serviceCategoryId1"]'
    );

    const barra = acharBarraDeBotoes();

    let urlTopo = '';

    try {
      urlTopo = window.top.location.href;
    } catch (_) {
      urlTopo = '(inacessível)';
    }

    return {
      script: CONFIG.VERSAO,
      ehTopo: window.top === window,
      url: location.href,
      urlTopo,

      temInputCategoria: !!input,
      valorCategoria: input ? input.value : null,

      categoriaEhAlvo: categoriaEhAlvo(),
      barraDeBotoesEncontrada: !!barra,
      botaoInjetado: !!document.getElementById(IDS.botao),

      protocoloOriginal: OriginalProtocol.ler(),
      protocoloAtual: Net.protocoloAtual(),
    };
  }

  function iniciar() {
    UI.injetarEstilo();

    setInterval(
      sincronizar,
      CONFIG.POLL_MS
    );

    sincronizar();

    window.tmProtocoloOriginal = {
      estado,

      diagnostico: () =>
        diagnostico(
          (OriginalProtocol.ler() || {}).protocolo || null,
          [],
          null
        ),
    };

    log(
      `v${CONFIG.VERSAO} ativo em ${window.top === window ? 'janela de topo' : 'iframe'}: ${location.pathname}`
    );
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', iniciar);
  } else {
    iniciar();
  }
})();
