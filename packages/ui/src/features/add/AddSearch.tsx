/**
 * Unified Add / Search screen (`DESIGN.md` §4.2):
 * - Single box accepting search queries, RSS/Atom URLs, website URLs, Apple links, and
 *   `itpc://`, `pcast://`, `pcast:`, `feed://`, `antennapod-subscribe://` schemes.
 * - Federated source chips: `All` (`combined`), `Apple`, `PodcastIndex`, `fyyd`, `gpodder`.
 * - Top Charts picker when input is empty.
 * - `⋮` overflow: *Import OPML…* and *Add local folder…*.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isMiniPodError, type ResolveResult, type SearchResult, type SourceId } from '@minipod/core';
import { dispatchBackNavigation } from '../../app/back';
import { useRouteStore } from '../../app/routes';
import { ArtworkImage, Chip, Icon, IconButton, Menu, shouldUseImageProxy, type MenuEntry } from '../../components/m3';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';
import { looksLikeUrlInput } from '../../lib/identity';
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

function normalizeTitleBase(title: string): string {
  const trimmed = title.trim().toLowerCase();
  const base = trimmed.split(/[｜|—–:：（(]|\s+-\s+/)[0]?.trim() ?? trimmed;
  return base.replace(/\s+/g, ' ');
}

export function findAlternativeSearchResult(
  clicked: SearchResult,
  candidates: readonly SearchResult[],
): SearchResult | undefined {
  const clickedHost = extractFeedDisplayHost(clicked.feedUrl);
  const clickedBase = normalizeTitleBase(clicked.title);
  const clickedFull = clicked.title.trim().toLowerCase();
  if (clickedBase.length < 2) return undefined;

  for (const cand of candidates) {
    if (cand.feedUrl === clicked.feedUrl) continue;
    const candHost = extractFeedDisplayHost(cand.feedUrl);
    if (clickedHost && candHost && candHost === clickedHost) continue;
    const candBase = normalizeTitleBase(cand.title);
    const candFull = cand.title.trim().toLowerCase();
    if (
      candBase === clickedBase ||
      (candBase.length >= 2 && (clickedFull.includes(candBase) || candFull.includes(clickedBase)))
    ) {
      return cand;
    }
  }
  return undefined;
}

function getAccessDeniedHost(err: unknown, fallbackUrl: string): string | undefined {
  if (!isMiniPodError(err)) return undefined;
  const isDenied = err.details?.['reason'] === 'access-denied' || err.details?.['status'] === 403;
  if (!isDenied) return undefined;
  const detailHost = typeof err.details?.['host'] === 'string' ? err.details['host'].trim() : '';
  return detailHost || extractFeedDisplayHost(fallbackUrl) || fallbackUrl;
}

const SOURCE_CHIPS: readonly {
  readonly id: SourceId;
  readonly labelKey:
    | 'add.sourceAll'
    | 'add.sourceApple'
    | 'add.sourcePodcastIndex'
    | 'add.sourceFyyd'
    | 'add.sourceGpodder';
}[] = [
  { id: 'combined', labelKey: 'add.sourceAll' },
  { id: 'apple', labelKey: 'add.sourceApple' },
  { id: 'podcastindex', labelKey: 'add.sourcePodcastIndex' },
  { id: 'fyyd', labelKey: 'add.sourceFyyd' },
  { id: 'gpodder', labelKey: 'add.sourceGpodder' },
];

export function AddSearch({ initialInput }: { readonly initialInput?: string | undefined }) {
  const host = useHost();
  const t = useT();

  const openFeedPreview = useRouteStore((s) => s.openFeedPreview);
  const setOpmlImportOpen = useRouteStore((s) => s.setOpmlImportOpen);
  const setLocalFolderOpen = useRouteStore((s) => s.setLocalFolderOpen);

  const [input, setInput] = useState(initialInput ?? '');
  const [source, setSource] = useState<SourceId>('combined');
  const [results, setResults] = useState<readonly SearchResult[]>(() => {
    const q = (initialInput ?? '').trim();
    return q ? (getHostViewCache(host).searchResultsByKey.get(`combined::${q}`) ?? []) : [];
  });
  const [searching, setSearching] = useState(false);
  const [resolving, setResolving] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const autoResolvedInitialRef = useRef<string | null>(null);
  const resolvingRef = useRef(false);
  const resultsRef = useRef<readonly SearchResult[]>(results);
  resultsRef.current = results;
  const sourceRef = useRef<SourceId>(source);
  sourceRef.current = source;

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
      const trimmed = rawUrl.trim();
      if (!trimmed || resolvingRef.current) return;
      resolvingRef.current = true;
      setResolving(true);
      try {
        const res = await host.search.resolveUrl(trimmed);
        routeResolveResult(trimmed, res);
      } catch (err) {
        const blockedHost = getAccessDeniedHost(err, trimmed);
        if (blockedHost) {
          const msg = t('add.feedAccessDenied', { host: blockedHost });
          const alt = clickedItem ? findAlternativeSearchResult(clickedItem, resultsRef.current) : undefined;
          if (alt) {
            const altHost = extractFeedDisplayHost(alt.feedUrl) ?? alt.source;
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

  useEffect(() => {
    inputRef.current?.focus();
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
            if (e.key === 'Enter' && isUrlLike) {
              e.preventDefault();
              void handleResolveUrl(trimmed);
            }
          }}
        />
        {input.length > 0 && (
          <IconButton
            icon="close"
            label={t('common.clear')}
            data-testid="add-clear-btn"
            onClick={() => {
              setInput('');
              inputRef.current?.focus();
            }}
          />
        )}
        <Menu label={t('common.more')} items={overflowItems} testId="add-overflow-btn" />
      </div>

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

          {searching && results.length === 0 ? (
            <div className="m-empty" data-testid="add-searching">
              {t('add.searching')}
            </div>
          ) : results.length === 0 ? (
            <div className="m-empty" data-testid="add-no-results">
              {t('add.noResults')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="add-results-list">
              {results.map((item, idx) => {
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
                        <div className="m-result-row__cover" style={{ display: 'grid', placeItems: 'center' }}>
                          <Icon name="podcasts" size={22} />
                        </div>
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
                    <span className="m-pill-badge">{item.source}</span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
