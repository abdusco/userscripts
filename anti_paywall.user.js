// ==UserScript==
// @name         anti paywall
// @namespace    http://tampermonkey.net/
// @version      0.17
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/anti_paywall.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/anti_paywall.user.js
// @description  try to take over the world!
// @author       https://github.com/abdusco
// @match        *://*/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=nytimes.com
// @grant        none
// ==/UserScript==

(async function () {
    "use strict";

    /** @type {Record<string, { paywallSelectors?: string[], removeSelectors?: string[], paywallText?: string[] }>} */
    const paywalls = {
        "www.theatlantic.com": {
            paywallText: ["Already a subscriber?", "already have an account"],
        },
        "www.newyorker.com": {
            paywallText: ["Already a subscriber?"],
        },
        "www.haaretz.com": {
            paywallText: ["Subscribe now"],
        },
        "www.nytimes.com": {
            paywallSelectors: ['[data-testid="gateway-content"]'],
        },
        "www.theguardian.com": {
            removeSelectors: [
                'aside:has([name="StickyBottomBanner"])',
                '#liveblog-body > article:has([data-testid="contributions-liveblog-epic"])',
                'gu-island:has([for="choicecard-epic-Contribution-Monthly"])',
            ],
        },
        "www.economist.com": {
            paywallSelectors: ['[data-test-id="regwall"]'],
            paywallText: ["Continue with a free trial"],
            removeSelectors: [".expandable-banner:has([href*=subscribe])"],
        },
        "www.spiegel.de": {
            paywallSelectors: ["[data-has-paid-access-hidden]"],
        },
        "www.zeit.de": {
            paywallSelectors: ['[id="paywall"]'],
        },
        "www.wired.com": {
            paywallText: ["read your last free article."],
        },
        "www.bloomberg.com": {
            paywallSelectors: ['[id="fortress-container-root"]'],
            paywallText: ["Subscribe now for uninterrupted access."],
        },
        "www.reuters.com": {
            paywallSelectors: ['[data-testid="paywall"]'],
            paywallText: ["Subscribe to Reuters to continue reading."],
        },
        "www.washingtonpost.com": {
            paywallText: ["Ways to read this article", "Already a subscriber"],
        },
    };

    let redirecting = false;
    let cancelled = false;
    /** @type {null | (() => void)} */
    let activationHandler = null;

    function removeActivationHandler() {
        if (!activationHandler) {
            return;
        }
        document.removeEventListener("visibilitychange", activationHandler);
        window.removeEventListener("focus", activationHandler);
        activationHandler = null;
    }

    function promptRedirect() {
        if (redirecting || cancelled) {
            return;
        }

        if (!confirm("Paywall detected. Do you want to redirect to the Internet Archive version?")) {
            cancelled = true;
            return;
        }

        const pageUrl = encodeURIComponent(window.location.href);
        window.location.href = `https://archive.is/latest/${pageUrl}`;
        redirecting = true;
    }

    function schedulePromptOnActivation() {
        if (activationHandler) {
            return;
        }

        activationHandler = () => {
            if (document.hidden) {
                return;
            }
            removeActivationHandler();
            promptRedirect();
        };

        document.addEventListener("visibilitychange", activationHandler);
        window.addEventListener("focus", activationHandler);
    }

    function handlePaywallPrompt() {
        if (redirecting) {
            console.log("Already redirecting to archive, skipping.");
            return;
        }

        if (cancelled) {
            return;
        }

        if (document.hidden) {
            console.log("Tab hidden; deferring paywall prompt until activation.");
            schedulePromptOnActivation();
            return;
        }

        removeActivationHandler();
        promptRedirect();
    }

    function getPageText(root = document.body) {
        let text = "";

        function traverse(node) {
            if (node.nodeType === Node.TEXT_NODE) {
                text += node.textContent + " ";
                return;
            }

            if (node.nodeType === Node.ELEMENT_NODE) {
                // Skip invisible or non-text elements if needed
                if (["SCRIPT", "STYLE", "NOSCRIPT"].includes(node.tagName)) {
                    return;
                }

                // Traverse light DOM children
                let child = node.firstChild;
                while (child) {
                    traverse(child);
                    child = child.nextSibling;
                }

                // Traverse shadow DOM if present
                if (node.shadowRoot) {
                    let shadowChild = node.shadowRoot.firstChild;
                    while (shadowChild) {
                        traverse(shadowChild);
                        shadowChild = shadowChild.nextSibling;
                    }
                }
            }
        }

        traverse(root);
        return text.replace(/\s+/g, " ").trim();
    }

    function applyConfig() {
        if (cancelled) {
            console.log("Operation cancelled by user.");
            return;
        }

        const config = paywalls[window.location.hostname];
        if (!config) {
            console.log(`No paywall configuration found for ${window.location.hostname}`);
            return;
        }

        config.removeSelectors?.forEach((sel) => {
            document.querySelectorAll(sel).forEach(($el) => $el.remove());
        });

        const hasPaywallElements = config.paywallSelectors?.some((sel) => document.querySelector(sel));
        const pageText = getPageText().toLowerCase();
        const hasPaywallText = config.paywallText?.some((text) => pageText.includes(text.toLowerCase()));

        if (hasPaywallElements || hasPaywallText) {
            handlePaywallPrompt();
        }
    }

    // Apply immediately on page load
    applyConfig();

    // Promise-based interval function
    const runInterval = async () => {
        return new Promise((resolve) => {
            let intervalCount = 0;
            const maxIntervalChecks = 4; // 4 checks at 0.5s = 2s total

            const intervalId = setInterval(() => {
                intervalCount++;
                console.log(`Interval check ${intervalCount}/${maxIntervalChecks}`);

                applyConfig();

                // After 2s (4 checks), clear interval and resolve the promise
                if (intervalCount >= maxIntervalChecks) {
                    clearInterval(intervalId);
                    resolve();
                }
            }, 500);
        });
    };

    await runInterval();
    console.log("Switching to mutation observer mode");

    // Set up mutation observer for continued monitoring
    const observer = new MutationObserver(() => {
        applyConfig();
    });

    observer.observe(document.body, { childList: true, subtree: true });
})();
