/**
 * Unified Add / Search screen (`DESIGN.md` §4.2):
 * - Single box accepting search queries, RSS/Atom URLs, website URLs, Apple links,
 *   Xiaoyuzhou/Ximalaya album/podcast links, share text, and
 *   `itpc://`, `pcast://`, `pcast:`, `feed://`, `antennapod-subscribe://` schemes.
 * - Federated source chips: `All` (`combined`), `Apple`, `PodcastIndex`, `fyyd`, `gpodder`.
 * - Auto-hides confirmed unreachable (403/404) results during the session, offers one-tap
 *   mirror retry, browser web-search handoff with return-to-app auto-paste, and configurable
 *   RSSHub instance via `⋮` overflow menu.
 * - Top Charts picker when input is empty.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_RSSHUB_INSTANCES,
  findOpenMirrorMatch,
  isMiniPodError,
  normalizeRsshubBaseUrl,
  type ResolveResult,
  type SearchResult,
  type SourceId,
} from '@minipod/core';
import { dispatchBackNavigation } from '../../app/back';
import { useRouteStore } from '../../app/routes';
import {
  ArtworkImage,
  ArtworkPlaceholder,
  Button,
  Chip,
  Dialog,
  Icon,
  IconButton,
  Menu,
  shouldUseImageProxy,
  type MenuEntry,
} from '../../components/m3';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';
import { ERROR_SNACKBAR_DURATION_MS, extractErrorMessage } from '../../lib/errors';
import { looksLikeUrlInput } from '../../lib/identity';
import { useSettingsStore } from '../../stores/settings';
import { showSnackbar } from '../../stores/snackbar';
import { getHostViewCache } from '../../stores/view-cache';
import { TopCharts } from './TopCharts';

const LOOKUP_PLACEHOLDER_HOSTS = new Set(['itunes.apple.com', 'podcasts.apple.com']);
const ERROR_SNACKBAR_MS = 4000;
const ACTION_ERROR_SNACKBAR_MS = 6000;

export function extractFeedDisplayHost(rawUrl: string): string | undefined {
  try {
    const host = new URL(rawUrl).hostname.trim().toLowerCase().replace(/^www\./, '');
    if (!host || LOOKUP_PLACEHOLDER_HOSTS.has(host)) return undefined;
    return host;
  } catch {
    return undefined;
  }
}

export function findAlternativeSearchResult(
  clicked: SearchResult,
  candidates: readonly SearchResult[],
): SearchResult | undefined {
  return findOpenMirrorMatch(clicked, candidates, {
    excludeSameFeedUrl: true,
    excludeSameHost: true,
  });
}

function getAccessDeniedHost(err: unknown, fallbackUrl: string): string | undefined {
  if (!isMiniPodError(err)) return undefined;
  const isDenied = err.details?.['reason'] === 'access-denied' || err.details?.['status'] === 403;
  if (!isDenied) return undefined;
  const detailHost = typeof err.details?.['host'] === 'string' ? err.details['host'].trim() : '';
  return detailHost || extractFeedDisplayHost(fallbackUrl) || fallbackUrl;
}

function isUnreachableSearchError(err: unknown): boolean {
  if (!isMiniPodError(err)) return false;
  return (
    err.code === 'feed-not-found' ||
    err.details?.['reason'] === 'access-denied' ||
    err.details?.['status'] === 403 ||
    err.details?.['status'] === 404 ||
    err.details?.['status'] === 410
  );
}

type SourceLabelKey =
  | 'add.sourceAll'
  | 'add.sourceApple'
  | 'add.sourcePodcastIndex'
  | 'add.sourceFyyd'
  | 'add.sourceGpodder';

const SOURCE_CHIPS: readonly {
  readonly id: SourceId;
  readonly labelKey: SourceLabelKey;
}[] = [
  { id: 'combined', labelKey: 'add.sourceAll' },
  { id: 'apple', labelKey: 'add.sourceApple' },
  { id: 'podcastindex', labelKey: 'add.sourcePodcastIndex' },
  { id: 'fyyd', labelKey: 'add.sourceFyyd' },
  { id: 'gpodder', labelKey: 'add.sourceGpodder' },
];

const SOURCE_LABEL_KEY_BY_ID: Readonly<Record<SourceId, SourceLabelKey>> = {
  combined: 'add.sourceAll',
  apple: 'add.sourceApple',
  podcastindex: 'add.sourcePodcastIndex',
  fyyd: 'add.sourceFyyd',
  gpodder: 'add.sourceGpodder',
};

export function AddSearch({ initialInput }: { readonly initialInput?: string | undefined }) {
  const host = useHost();
  const t = useT();

  const openFeedPreview = useRouteStore((s) => s.openFeedPreview);
  const setOpmlImportOpen = useRouteStore((s) => s.setOpmlImportOpen);
  const setLocalFolderOpen = useRouteStore((s) => s.setLocalFolderOpen);
  const currentRsshubBaseUrl = useSettingsStore((s) => s.settings.rsshubBaseUrl ?? '');
  const updateSettings = useSettingsStore((s) => s.update);

  const [input, setInput] = useState(initialInput ?? '');
  const [source, setSource] = useState<SourceId>('combined');
  const [results, setResults] = useState<readonly SearchResult[]>(() => {
    const q = (initialInput ?? '').trim();
    return q ? (getHostViewCache(host).searchResultsByKey.get(`combined::${q}`) ?? []) : [];
  });
  const [searching, setSearching] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [, setUnavailableVersion] = useState(0);
  const [showReturnPasteBanner, setShowReturnPasteBanner] = useState(false);
  const [rsshubDialogOpen, setRsshubDialogOpen] = useState(false);
  const [rsshubDraft, setRsshubDraft] = useState(currentRsshubBaseUrl);
  const [rsshubSaving, setRsshubSaving] = useState(false);
  const [rsshubError, setRsshubError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const autoResolvedInitialRef = useRef<string | null>(null);
  const resolvingRef = useRef(false);
  const rsshubSavingRef = useRef(false);
  const rsshubSessionRef = useRef(0);
  const rsshubSaveOpRef = useRef(0);
  const resultsRef = useRef<readonly SearchResult[]>(results);
  resultsRef.current = results;
  const sourceRef = useRef<SourceId>(source);
  sourceRef.current = source;
  const awaitingWebPasteRef = useRef(false);
  const lastAutoPastedRef = useRef<string | null>(null);

  const unavailableSet = getHostViewCache(host).unavailableFeedUrls;
  const visibleResults = results.filter((item) => !unavailableSet.has(item.feedUrl));
  const hiddenUnavailableCount = results.length - visibleResults.length;

  const handleSelectSource = useCallback(
    (nextSource: SourceId) => {
      setSource(nextSource);
      const q = input.trim();
      if (q) {
        const cached = getHostViewCache(host).searchResultsByKey.get(`${nextSource}::${q}`);
        if (cached !== undefined) {
          setResults(cached);
        }
      }
    },
    [host, input],
  );

  const routeResolveResult = useCallback(
    (rawUrl: string, res: ResolveResult) => {
      if (res.kind === 'feed') {
        openFeedPreview({ url: res.preview.url, preview: res.preview });
      } else if (res.kind === 'auth-required') {
        openFeedPreview({
          url: res.url,
          authChallenge: {
            url: res.url,
            ...(res.realm !== undefined ? { realm: res.realm } : {}),
          },
        });
      } else if (res.kind === 'choices') {
        openFeedPreview({
          url: res.pageUrl,
          choices: { pageUrl: res.pageUrl, items: res.choices },
        });
      } else {
        void rawUrl;
      }
    },
    [openFeedPreview],
  );

  const handleResolveUrl = useCallback(
    async (rawUrl: string, clickedItem?: SearchResult) => {
      const trimmedUrl = rawUrl.trim();
      if (!trimmedUrl || resolvingRef.current) return;
      resolvingRef.current = true;
      setResolving(true);
      try {
        const res = await host.search.resolveUrl(trimmedUrl);
        routeResolveResult(trimmedUrl, res);
      } catch (err) {
        if (clickedItem && isUnreachableSearchError(err)) {
          getHostViewCache(host).unavailableFeedUrls.add(clickedItem.feedUrl);
          setUnavailableVersion((v) => v + 1);
        }
        const blockedHost = getAccessDeniedHost(err, trimmedUrl);
        if (blockedHost) {
          const msg = t('add.feedAccessDenied', { host: blockedHost });
          const remaining = resultsRef.current.filter(
            (r) => !getHostViewCache(host).unavailableFeedUrls.has(r.feedUrl),
          );
          const alt = clickedItem ? findAlternativeSearchResult(clickedItem, remaining) : undefined;
          if (alt) {
            const altHost =
              extractFeedDisplayHost(alt.feedUrl) ??
              (SOURCE_LABEL_KEY_BY_ID[alt.source] ? t(SOURCE_LABEL_KEY_BY_ID[alt.source]) : alt.source);
            showSnackbar(msg, {
              tone: 'error',
              durationMs: ACTION_ERROR_SNACKBAR_MS,
              action: {
                label: t('add.tryAlternativeHost', { host: altHost }),
                run: () => {
                  void handleResolveUrl(alt.feedUrl, alt);
                },
              },
            });
          } else if (clickedItem && sourceRef.current !== 'combined') {
            showSnackbar(msg, {
              tone: 'error',
              durationMs: ACTION_ERROR_SNACKBAR_MS,
              action: {
                label: t('add.searchAllSources'),
                run: () => {
                  handleSelectSource('combined');
                },
              },
            });
          } else {
            showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_MS });
          }
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_MS });
        }
      } finally {
        resolvingRef.current = false;
        setResolving(false);
      }
    },
    [handleSelectSource, host, routeResolveResult, t],
  );

  const handlePasteFromClipboard = useCallback(
    async (silent: boolean): Promise<boolean> => {
      try {
        const readText = navigator.clipboard?.readText;
        if (typeof readText !== 'function') {
          if (!silent) {
            showSnackbar(t('add.clipboardDenied'), { tone: 'warning', durationMs: ERROR_SNACKBAR_MS });
            inputRef.current?.focus();
          }
          return false;
        }
        const raw = (await readText.call(navigator.clipboard)).trim();
        if (!raw) {
          if (!silent) showSnackbar(t('add.clipboardEmpty'));
          return false;
        }
        if (looksLikeUrlInput(raw)) {
          if (silent && raw === lastAutoPastedRef.current) return false;
          lastAutoPastedRef.current = raw;
          awaitingWebPasteRef.current = false;
          setShowReturnPasteBanner(false);
          setInput(raw);
          void handleResolveUrl(raw);
          return true;
        }
        if (!silent) {
          setInput(raw);
          setShowReturnPasteBanner(false);
          inputRef.current?.focus();
        }
        return false;
      } catch {
        if (!silent) {
          showSnackbar(t('add.clipboardDenied'), { tone: 'warning', durationMs: ERROR_SNACKBAR_MS });
          inputRef.current?.focus();
        }
        return false;
      }
    },
    [handleResolveUrl, t],
  );

  const handleOpenWebSearch = useCallback(
    (target: 'xiaoyuzhou' | 'ximalaya') => {
      const q = input.trim();
      if (!q) return;
      const siteQuery =
        target === 'xiaoyuzhou'
          ? `site:xiaoyuzhoufm.com/podcast ${q}`
          : `site:ximalaya.com/album ${q}`;
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(siteQuery)}`;
      awaitingWebPasteRef.current = true;
      setShowReturnPasteBanner(false);
      void host.files.openExternal(searchUrl);
    },
    [host, input],
  );

  // When returning from an external browser search, attempt silent clipboard auto-paste;
  // if OS gesture policy blocks silent read (e.g. iOS WKWebView), show a one-tap paste banner.
  useEffect(() => {
    const onReturnToApp = () => {
      if (!awaitingWebPasteRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void handlePasteFromClipboard(true).then((autoOpened) => {
        if (!autoOpened && awaitingWebPasteRef.current) {
          setShowReturnPasteBanner(true);
        }
      });
    };
    window.addEventListener('focus', onReturnToApp);
    document.addEventListener('visibilitychange', onReturnToApp);
    return () => {
      window.removeEventListener('focus', onReturnToApp);
      document.removeEventListener('visibilitychange', onReturnToApp);
    };
  }, [handlePasteFromClipboard]);

  useEffect(() => {
    mountedRef.current = true;
    inputRef.current?.focus();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialInput !== undefined && initialInput !== autoResolvedInitialRef.current) {
      autoResolvedInitialRef.current = initialInput;
      setInput(initialInput);
      if (looksLikeUrlInput(initialInput)) {
        void handleResolveUrl(initialInput);
      }
    }
  }, [initialInput, handleResolveUrl]);

  const trimmed = input.trim();
  const isUrlLike = looksLikeUrlInput(trimmed);

  // Debounced federated search when input is non-empty text
  useEffect(() => {
    if (!trimmed) {
      setResults([]);
      setSearching(false);
      return;
    }
    const cacheKey = `${source}::${trimmed}`;
    const cached = getHostViewCache(host).searchResultsByKey.get(cacheKey);
    if (cached !== undefined) {
      setResults(cached);
    }
    const ctrl = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void host.search
        .query(trimmed, source, ctrl.signal)
        .then((items) => {
          if (!ctrl.signal.aborted) {
            getHostViewCache(host).searchResultsByKey.set(cacheKey, items);
            setResults(items);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            if (!getHostViewCache(host).searchResultsByKey.has(cacheKey)) {
              setResults([]);
            }
            setSearching(false);
          }
        });
    }, 150);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [trimmed, source, host]);

  const openRsshubDialog = useCallback(() => {
    rsshubSessionRef.current += 1;
    setRsshubDraft(currentRsshubBaseUrl);
    setRsshubError(null);
    setRsshubDialogOpen(true);
  }, [currentRsshubBaseUrl]);

  const closeRsshubDialog = useCallback(() => {
    if (rsshubSavingRef.current) return;
    rsshubSessionRef.current += 1;
    setRsshubDialogOpen(false);
    setRsshubError(null);
  }, []);

  const handleSaveRsshub = useCallback(async () => {
    if (rsshubSavingRef.current) return;
    const session = rsshubSessionRef.current;
    const opId = ++rsshubSaveOpRef.current;
    rsshubSavingRef.current = true;
    setRsshubSaving(true);
    setRsshubError(null);
    try {
      const normalized = normalizeRsshubBaseUrl(rsshubDraft) ?? '';
      await updateSettings(host, { rsshubBaseUrl: normalized });
      getHostViewCache(host).searchResultsByKey.clear();
      getHostViewCache(host).unavailableFeedUrls.clear();
      if (mountedRef.current) {
        setUnavailableVersion((v) => v + 1);
        if (session === rsshubSessionRef.current) {
          setRsshubDialogOpen(false);
        }
        showSnackbar(t('add.rsshubSaved'));
      }
    } catch (err) {
      if (mountedRef.current) {
        const msg = extractErrorMessage(err, t('add.rsshubSaveFailed'));
        if (session === rsshubSessionRef.current) {
          setRsshubError(msg);
        }
        showSnackbar(msg, {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      if (rsshubSaveOpRef.current === opId) {
        rsshubSavingRef.current = false;
        if (mountedRef.current) {
          setRsshubSaving(false);
        }
      }
    }
  }, [host, rsshubDraft, t, updateSettings]);

  const overflowItems: MenuEntry[] = [
    {
      key: 'import-opml',
      label: t('add.importOpml'),
      icon: 'rss',
      testId: 'add-menu-import-opml',
      onSelect: () => setOpmlImportOpen(true),
    },
    ...(host.info.capabilities.localFolderFeeds
      ? [
          {
            key: 'add-local-folder',
            label: t('add.addLocalFolder'),
            icon: 'folder' as const,
            testId: 'add-menu-local-folder',
            onSelect: () => setLocalFolderOpen(true),
          },
        ]
      : []),
    {
      key: 'rsshub-settings',
      label: t('add.rsshubSettings'),
      icon: 'link',
      testId: 'add-menu-rsshub',
      onSelect: openRsshubDialog,
    },
  ];

  return (
    <div className="m-page" data-testid="add-search-screen">
      <div className="m-search-bar">
        <IconButton
          icon="back"
          label={t('common.back')}
          data-testid="add-back-btn"
          onClick={() => dispatchBackNavigation()}
        />
        <input
          ref={inputRef}
          className="m-search-bar__input"
          type="text"
          placeholder={t('add.placeholder')}
          aria-label={t('add.placeholder')}
          data-testid="add-search-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && isUrlLike) {
              e.preventDefault();
              void handleResolveUrl(trimmed);
            }
          }}
        />
        {input.length === 0 ? (
          <IconButton
            icon="paste"
            label={t('add.pasteLink')}
            data-testid="add-paste-btn"
            onClick={() => {
              void handlePasteFromClipboard(false);
            }}
          />
        ) : (
          <IconButton
            icon="close"
            label={t('common.clear')}
            data-testid="add-clear-btn"
            onClick={() => {
              setInput('');
              setShowReturnPasteBanner(false);
              awaitingWebPasteRef.current = false;
              inputRef.current?.focus();
            }}
          />
        )}
        <Menu label={t('common.more')} items={overflowItems} testId="add-overflow-btn" />
      </div>

      {showReturnPasteBanner && (
        <button
          type="button"
          className="m-open-url-card"
          disabled={resolving}
          data-testid="add-return-paste-btn"
          onClick={() => {
            void handlePasteFromClipboard(false);
          }}
        >
          <Icon name="paste" size={22} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ font: 'var(--md-sys-typescale-title-small)' }}>
              {resolving ? t('common.loading') : t('add.returnPasteTitle')}
            </div>
            <div
              style={{
                font: 'var(--md-sys-typescale-body-small)',
                color: 'var(--md-sys-color-on-surface-variant)',
              }}
            >
              {t('add.returnPasteHint')}
            </div>
          </div>
        </button>
      )}

      {trimmed.length === 0 ? (
        <TopCharts
          onSelectResult={(item) => {
            void handleResolveUrl(item.feedUrl);
          }}
        />
      ) : (
        <>
          {isUrlLike && (
            <button
              type="button"
              className="m-open-url-card"
              disabled={resolving}
              data-testid="add-open-url-btn"
              onClick={() => {
                void handleResolveUrl(trimmed);
              }}
            >
              <Icon name="rss" size={24} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ font: 'var(--md-sys-typescale-title-small)' }}>
                  {resolving ? t('common.loading') : t('add.openFeed')}
                </div>
                <div
                  style={{
                    font: 'var(--md-sys-typescale-body-small)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {t('add.openFeedHint', { url: trimmed })}
                </div>
              </div>
            </button>
          )}

          <div className="m-chips" role="tablist" aria-label={t('add.directoriesLabel')}>
            {SOURCE_CHIPS.map((chip) => (
              <Chip
                key={chip.id}
                selected={source === chip.id}
                testId={`source-chip-${chip.id}`}
                onClick={() => handleSelectSource(chip.id)}
              >
                {t(chip.labelKey)}
              </Chip>
            ))}
          </div>

          {!isUrlLike && host.info.capabilities.openExternal && (
            <div
              data-testid="add-web-search-helper"
              aria-label={t('add.webSearchLabel')}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                padding: '2px 0 6px',
              }}
            >
              <Button
                variant="outlined"
                className="m-btn--compact"
                icon="openExternal"
                data-testid="add-web-search-xiaoyuzhou"
                onClick={() => handleOpenWebSearch('xiaoyuzhou')}
              >
                {t('add.webSearchXiaoyuzhou')}
              </Button>
              <Button
                variant="outlined"
                className="m-btn--compact"
                icon="openExternal"
                data-testid="add-web-search-ximalaya"
                onClick={() => handleOpenWebSearch('ximalaya')}
              >
                {t('add.webSearchXimalaya')}
              </Button>
            </div>
          )}

          {searching && visibleResults.length === 0 ? (
            <div className="m-empty" data-testid="add-searching">
              {t('add.searching')}
            </div>
          ) : visibleResults.length === 0 ? (
            <div className="m-empty" data-testid="add-no-results">
              {t('add.noResults')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="add-results-list">
              {visibleResults.map((item, idx) => {
                const feedHost = extractFeedDisplayHost(item.feedUrl);
                const subtitle =
                  item.author && feedHost ? `${item.author} · ${feedHost}` : item.author || feedHost;
                return (
                  <button
                    key={`${item.source}-${item.feedUrl}-${idx}`}
                    type="button"
                    className="m-result-row"
                    data-testid={`search-result-${idx}`}
                    onClick={() => {
                      void handleResolveUrl(item.feedUrl, item);
                    }}
                  >
                    <ArtworkImage
                      src={item.imageUrl}
                      allowProxyFallback={shouldUseImageProxy(host.info.platform)}
                      className="m-result-row__cover"
                      loading="lazy"
                      placeholder={
                        <ArtworkPlaceholder
                          title={item.title}
                          className="m-result-row__cover"
                          iconSize={22}
                        />
                      }
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          font: 'var(--md-sys-typescale-title-small)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.title}
                      </div>
                      {subtitle && (
                        <div
                          data-testid={`search-result-subtitle-${idx}`}
                          style={{
                            font: 'var(--md-sys-typescale-body-small)',
                            color: 'var(--md-sys-color-on-surface-variant)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {subtitle}
                        </div>
                      )}
                    </div>
                    <span
                      className="m-pill-badge m-pill-badge--neutral"
                      data-testid={`search-result-source-${idx}`}
                    >
                      {SOURCE_LABEL_KEY_BY_ID[item.source]
                        ? t(SOURCE_LABEL_KEY_BY_ID[item.source])
                        : item.source}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {hiddenUnavailableCount > 0 && (
            <div
              data-testid="add-filtered-unavailable-hint"
              style={{
                font: 'var(--md-sys-typescale-body-small)',
                color: 'var(--md-sys-color-on-surface-variant)',
                textAlign: 'center',
                padding: '4px 12px 0',
              }}
            >
              {t('add.filteredUnavailableHint', { count: hiddenUnavailableCount })}
            </div>
          )}
        </>
      )}

      <Dialog
        open={rsshubDialogOpen}
        onClose={closeRsshubDialog}
        title={t('add.rsshubTitle')}
        testId="rsshub-dialog"
        actions={
          <>
            <Button
              variant="text"
              disabled={rsshubSaving}
              data-testid="rsshub-cancel-btn"
              onClick={closeRsshubDialog}
            >
              {t('common.cancel')}
            </Button>
            <Button
              disabled={rsshubSaving}
              data-testid="rsshub-save-btn"
              onClick={() => {
                void handleSaveRsshub();
              }}
            >
              {t('common.save')}
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ margin: 0, font: 'var(--md-sys-typescale-body-small)', color: 'var(--md-sys-color-on-surface-variant)' }}>
            {t('add.rsshubHint')}
          </p>
          {rsshubError && (
            <div className="m-error-banner" role="alert" data-testid="rsshub-error">
              {rsshubError}
            </div>
          )}
          <label className="m-field">
            <span className="m-field__label">{t('add.rsshubUrlLabel')}</span>
            <input
              className="m-field__input"
              type="url"
              placeholder={DEFAULT_RSSHUB_INSTANCES[0]}
              data-testid="rsshub-url-input"
              value={rsshubDraft}
              onChange={(e) => {
                setRsshubDraft(e.target.value);
                if (rsshubError) setRsshubError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleSaveRsshub();
                }
              }}
            />
          </label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {DEFAULT_RSSHUB_INSTANCES.map((inst) => {
              const label = extractFeedDisplayHost(inst) ?? inst;
              const selected = normalizeRsshubBaseUrl(rsshubDraft) === inst;
              return (
                <Chip
                  key={inst}
                  selected={selected}
                  testId={`rsshub-preset-${label}`}
                  onClick={() => {
                    setRsshubDraft(selected ? '' : inst);
                    if (rsshubError) setRsshubError(null);
                  }}
                >
                  {label}
                </Chip>
              );
            })}
          </div>
        </div>
      </Dialog>
    </div>
  );
}
