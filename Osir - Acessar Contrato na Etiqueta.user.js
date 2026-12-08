// ==UserScript==
// @name         Osir - Acessar Contrato na Etiqueta
// @namespace    https://github.com/Lucashackd/Scripts-Osirnet
// @version      2.2
// @description  Abre o contrato e acessa automaticamente a conexão quando existe apenas uma.
// @author       Lucas Hackbart Döhnert
// @match        https://erp.osirnet.com.br/ui/*/legacy/operations/*
// @match        https://erp.osirnet.com.br/legacy/operations/*
// @match        https://erp.osirnet.com.br/authentication_contracts/contract_panel/*
// @match        *://*.osirnet.com.br/ui/*/legacy/operations/*
// @match        *://*.osirnet.com.br/*
// @grant        none
// @license      MIT
// @homepageURL  https://github.com/Lucashackd/Scripts-Osirnet
// @downloadURL  https://raw.githubusercontent.com/Lucashackd/Scripts-Osirnet/main/Osir%20-%20Acessar%20Contrato%20na%20Etiqueta.user.js
// @updateURL    https://raw.githubusercontent.com/Lucashackd/Scripts-Osirnet/main/Osir%20-%20Acessar%20Contrato%20na%20Etiqueta.user.js
// @supportURL   https://github.com/Lucashackd/Scripts-Osirnet/issues
// ==/UserScript==

(function () {
    'use strict';

    const buttonId = 'btn-abrir-contrato-tampermonkey';

    // Identificador exclusivo da abertura pelo botão.
    const autoClickParam = 'tm_auto_contrato';
    const autoClickValue = '1';

    // Tempo de estabilização da tabela.
    const tempoEstabilizacao = 100;

    const buttonStyles = `
        margin-right: 16px;
        padding: 6px 16px;
        background-color: #f2f2f2;
        color: #09536F;
        border: none;
        border-radius: 4px;
        cursor: pointer;
        font-family: Roboto, Arial, sans-serif;
        font-size: 14px;
        font-weight: bold;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        transition: background-color 0.2s;
    `;

    // =========================================================
    // ETAPA 1: IDENTIFICAR O NÚMERO DO CONTRATO
    // =========================================================

    function getNumeroContrato() {
        const subtitulos = document.querySelectorAll(
            'h6.MuiTypography-root.MuiTypography-subtitle1'
        );

        for (const h6 of subtitulos) {
            if (h6.textContent.trim() !== 'Número:') {
                continue;
            }

            const pValue = h6.nextElementSibling;

            if (
                pValue &&
                pValue.tagName.toLowerCase() === 'p' &&
                pValue.classList.contains('MuiTypography-body1')
            ) {
                const valor = pValue.textContent.trim();

                if (valor) {
                    return valor;
                }
            }
        }

        return null;
    }

    // =========================================================
    // ETAPA 2: INJETAR O BOTÃO CONTRATO
    // =========================================================

    function injectButton() {
        const numeroContrato = getNumeroContrato();

        const container = document.querySelector(
            '.MuiToolbar-root.MuiToolbar-regular.MuiToolbar-gutters'
        );

        const existingBtn = document.getElementById(buttonId);

        if (!numeroContrato || !container) {
            if (existingBtn) {
                existingBtn.remove();
            }

            return;
        }

        if (existingBtn) {
            return;
        }

        const btn = document.createElement('button');

        btn.id = buttonId;
        btn.style.cssText = buttonStyles;

        btn.innerHTML = `
            Contrato
            <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
            >
                <line x1="5" y1="12" x2="19" y2="12"></line>
                <polyline points="12 5 19 12 12 19"></polyline>
            </svg>
        `;

        btn.onmouseover = () => {
            btn.style.backgroundColor = '#ffffff';
        };

        btn.onmouseout = () => {
            btn.style.backgroundColor = '#f2f2f2';
        };

        btn.addEventListener('click', () => {
            const valorCapturado = getNumeroContrato();

            if (!valorCapturado) {
                alert(
                    'Não foi possível ler o número do contrato no momento do clique.'
                );

                return;
            }

            const baseUrl =
                'https://erp.osirnet.com.br/authentication_contracts/contract_panel/';

            const url = new URL(
                baseUrl + encodeURIComponent(valorCapturado)
            );

            // Identifica que o painel foi aberto pelo botão.
            url.searchParams.set(autoClickParam, autoClickValue);

            window.open(url.toString(), '_blank');
        });

        container.prepend(btn);
    }

    // =========================================================
    // ETAPA 3: IDENTIFICAR A ORIGEM DA ABERTURA
    // =========================================================

    function isPaginaPainelContrato() {
        return window.location.pathname.includes(
            '/authentication_contracts/contract_panel/'
        );
    }

    function foiAbertoPeloBotao() {
        const params = new URLSearchParams(
            window.location.search
        );

        return (
            isPaginaPainelContrato() &&
            params.get(autoClickParam) === autoClickValue
        );
    }

    // =========================================================
    // ETAPA 4: ALERTA DE MÚLTIPLAS CONEXÕES
    // =========================================================


function mostrarAvisoMultiplasConexoes() {
    const avisoId = 'tm-aviso-multiplas-conexoes';
    const duracaoAviso = 4000;

    const avisoExistente = document.getElementById(avisoId);

    if (avisoExistente) {
        avisoExistente.remove();
    }

    const aviso = document.createElement('div');

    aviso.id = avisoId;

    aviso.innerHTML = `
        <svg
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#DC3545"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            style="flex-shrink: 0;"
            aria-hidden="true"
        >
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
            <line x1="12" y1="9" x2="12" y2="13"></line>
            <line x1="12" y1="17" x2="12.01" y2="17"></line>
        </svg>

        <div style="
            display: flex;
            flex-direction: column;
            gap: 3px;
            min-width: 0;
        ">
            <span style="font-weight: 700;">
                Mais de uma conexão encontrada.
            </span>

            <span style="font-weight: 400;">
                Selecione manualmente.
            </span>
        </div>

        <div
            id="tm-aviso-progress"
            style="
                position: absolute;
                bottom: 0;
                left: 0;
                width: 100%;
                height: 4px;
                background-color: #DC3545;
                transform: scaleX(1);
                transform-origin: left center;
                transition: none;
            "
        ></div>
    `;

    Object.assign(aviso.style, {
        position: 'fixed',
        top: '20px',
        right: '20px',
        zIndex: '2147483647',

        display: 'flex',
        alignItems: 'center',
        gap: '12px',

        padding: '15px 18px 17px',

        backgroundColor: '#292929',
        color: '#F5F5F5',

        fontFamily: 'Roboto, Arial, sans-serif',
        fontSize: '14px',
        lineHeight: '1.4',

        border: '1px solid #444444',
        borderRadius: '6px',

        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.3)',

        maxWidth: '360px',
        minWidth: '300px',
        boxSizing: 'border-box',

        overflow: 'hidden',

        opacity: '0',
        transform: 'translateY(-10px)',

        transition: 'opacity 0.2s ease, transform 0.2s ease',

        pointerEvents: 'none'
    });

    aviso.setAttribute('role', 'alert');

    (document.body || document.documentElement).appendChild(aviso);

    const progressBar = aviso.querySelector('#tm-aviso-progress');

    // Animação de entrada e início da contagem regressiva.
    requestAnimationFrame(() => {
        aviso.style.opacity = '1';
        aviso.style.transform = 'translateY(0)';

        progressBar.style.transition =
            `transform ${duracaoAviso}ms linear`;

        requestAnimationFrame(() => {
            progressBar.style.transform = 'scaleX(0)';
        });
    });

    // Remove o alerta após 7 segundos.
    setTimeout(() => {
        aviso.style.opacity = '0';
        aviso.style.transform = 'translateY(-10px)';

        setTimeout(() => {
            aviso.remove();
        }, 200);

    }, duracaoAviso);
}


    // =========================================================
    // ETAPA 5: VERIFICAR ALTERAÇÕES RELEVANTES NA TABELA
    // =========================================================

    function mutacaoAfetaTabela(registro) {

        const alvo = registro.target;

        // Verifica alterações dentro de uma linha.
        if (
            alvo.nodeType === Node.ELEMENT_NODE &&
            alvo.closest('tr.line')
        ) {
            return true;
        }

        // Verifica linhas adicionadas ou removidas.
        const nos = [
            ...registro.addedNodes,
            ...registro.removedNodes
        ];

        for (const no of nos) {
            if (no.nodeType !== Node.ELEMENT_NODE) {
                continue;
            }

            if (
                no.matches('tr.line') ||
                no.querySelector('tr.line')
            ) {
                return true;
            }
        }

        return false;
    }

    // =========================================================
    // ETAPA 6: PROCESSAR A TABELA DE CONEXÕES
    // =========================================================

    function iniciarAutomacaoPainel() {

        // Não executa se não foi aberto pelo botão.
        if (!foiAbertoPeloBotao()) {
            return;
        }

        let concluido = false;
        let timerEstabilizacao = null;

        const observer = new MutationObserver((registros) => {

            // Ignora alterações que não envolvem a tabela.
            const alteracaoRelevante = registros.some(
                mutacaoAfetaTabela
            );

            if (alteracaoRelevante) {
                verificarConexoes();
            }
        });

        // Encerra a automação e libera os recursos.
        function encerrarAutomacao() {
            concluido = true;

            if (timerEstabilizacao !== null) {
                clearTimeout(timerEstabilizacao);
                timerEstabilizacao = null;
            }

            observer.disconnect();
        }

        // Obtém as linhas atuais da tabela.
        function obterLinhas() {
            return document.querySelectorAll('tr.line');
        }

        // Verificação final antes do clique.
        function processarTabela() {
            if (concluido) {
                return;
            }

            const linhas = obterLinhas();

            // Mais de uma conexão: exige seleção manual.
            if (linhas.length > 1) {
                encerrarAutomacao();
                mostrarAvisoMultiplasConexoes();
                return;
            }

            // Nenhuma conexão disponível.
            if (linhas.length === 0) {
                return;
            }

            // Apenas uma conexão: localiza o link da terceira coluna.
            const link = linhas[0].querySelector(
                'td:nth-child(3) a.aDataLink'
            );

            if (!link || !link.textContent.trim()) {
                return;
            }

            // Impede execuções duplicadas.
            encerrarAutomacao();

            // Executa o clique original do ERP.
            link.click();
        }

        // Verifica as conexões e controla a espera.
        function verificarConexoes() {
            if (concluido) {
                return;
            }

            const linhas = obterLinhas();

            // Mais de uma linha: interrupção imediata.
            if (linhas.length > 1) {
                encerrarAutomacao();
                mostrarAvisoMultiplasConexoes();
                return;
            }

            // Nenhuma linha: aguarda o carregamento.
            if (linhas.length === 0) {
                if (timerEstabilizacao !== null) {
                    clearTimeout(timerEstabilizacao);
                    timerEstabilizacao = null;
                }

                return;
            }

            // Uma linha: aguarda 100 ms sem alterações relevantes.
            if (timerEstabilizacao !== null) {
                clearTimeout(timerEstabilizacao);
            }

            timerEstabilizacao = setTimeout(() => {
                timerEstabilizacao = null;
                processarTabela();
            }, tempoEstabilizacao);
        }

        // Observa a criação e atualização da tabela.
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true
        });

        // Primeira verificação imediata.
        verificarConexoes();
    }

    // =========================================================
    // ETAPA 7: INICIALIZAÇÃO
    // =========================================================

    iniciarAutomacaoPainel();

    // Observa alterações na página original para manter o botão.
    const pageObserver = new MutationObserver(() => {
        injectButton();
    });

    if (document.body) {
        pageObserver.observe(document.body, {
            childList: true,
            subtree: true
        });
    }

    injectButton();

})();
