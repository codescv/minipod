/**
 * Podcast Detail screen (`DESIGN.md` §4.3 + `v0.1.5`):
 * - Header (`←`, title, `⋮` Manage downloads when non-empty / Refresh / Visit website / Set credentials / Copy URL / Unsubscribe)
 * - Hero (cover, author, 3-line expandable description)
 * - Strictly 3 filter chips: `All` / `Unplayed` / `Downloaded`
 * - Gesture-driven `EpisodeRow` items + immediate swipe-right dismiss (with Undo) + RFC 5005 *Load older episodes*
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  EpisodeFilter,
  EpisodeKey,
  EpisodeRow as EpisodeRowModel,
  Feed,
  FeedKey,
} from '@minipod/core';
import { dispatchBackNavigation } from '../../app/back';
import { useRouteStore } from '../../app/routes';
import {
  ArtworkImage,
  ArtworkPlaceholder,
  Button,
  Chip,
  cx,
  Dialog,
  Icon,
  IconButton,
  Menu,
  preloadArtworkUrls,
  shouldUseImageProxy,
  type MenuEntry,
} from '../../components/m3';
import { useDownloadedCount } from '../../hooks/useDownloadedCount';
import { useProgressiveLimit } from '../../hooks/useProgressiveLimit';
import { useHost } from '../../host/HostContext';
import { useHostEvents } from '../../host/useHostEvents';
import { useT } from '../../i18n';
import { copyTextToClipboard } from '../../lib/clipboard';
import { ERROR_SNACKBAR_DURATION_MS, extractErrorMessage } from '../../lib/errors';
import { stripHtmlToText } from '../../lib/format';
import { usePlayerState } from '../../player/usePlayer';
import { useListReloadFilter } from '../../hooks/useListReloadFilter';
import { showSnackbar } from '../../stores/snackbar';
import {
  applyDownloadProgressToViewCache,
  applyDownloadStateToViewCache,
  filterCachedEpisodeRows,
  getHostViewCache,
  recomputeHostTimelineAndDownloads,
  type EpisodeSortOrder,
} from '../../stores/view-cache';
import { EpisodeRow } from './EpisodeRow';

/** Episodes mounted on frame 0; the IntersectionObserver sentinel adds this many per step. */
export const DETAIL_PAGE_SIZE = 60;

export function PodcastDetail({ feedKey }: { readonly feedKey: FeedKey }) {
  const host = useHost();
  const t = useT();
  // Low-frequency player state: never re-render the episode list on playback position ticks.
  const player = usePlayerState();
  const openDownloads = useRouteStore((s) => s.openDownloads);
  const downloadedCount = useDownloadedCount();
  const activeEpisodeKeyRef = useRef<EpisodeKey | undefined>(player.episode?.episodeKey);
  activeEpisodeKeyRef.current = player.episode?.episodeKey;

  const [feed, setFeed] = useState<Feed | null>(
    () => getHostViewCache(host).feedsByKey.get(feedKey) ?? null,
  );
  const [allRows, setAllRows] = useState<readonly EpisodeRowModel[]>(
    () => getHostViewCache(host).episodesByFeed.get(feedKey) ?? [],
  );
  const [filter, setFilter] = useState<EpisodeFilter>('all');
  const [sortOrder, setSortOrder] = useState<EpisodeSortOrder>(
    () => getHostViewCache(host).feedSortOrder.get(feedKey) ?? 'desc',
  );
  const [rows, setRows] = useState<readonly EpisodeRowModel[]>(
    () => getHostViewCache(host).episodesByFeed.get(feedKey) ?? [],
  );
  const [loading, setLoading] = useState<boolean>(
    () => !getHostViewCache(host).episodesByFeed.has(feedKey),
  );
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<EpisodeKey>>(() => new Set());
  const [descExpanded, setDescExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [unsubscribing, setUnsubscribing] = useState(false);
  const [credsDialogOpen, setCredsDialogOpen] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [savingCredentials, setSavingCredentials] = useState(false);
  const [credsError, setCredsError] = useState<string | null>(null);
  const inlineUndoKeysRef = useRef<Set<EpisodeKey>>(new Set());
  const prevFeedKeyRef = useRef(feedKey);
  const mountedRef = useRef(true);
  const activeFeedKeyRef = useRef(feedKey);
  const activeFilterRef = useRef<EpisodeFilter>(filter);
  const reloadSeqRef = useRef(0);
  const allFetchSeqRef = useRef(0);
  const refreshingRef = useRef(false);
  const refreshOpRef = useRef(0);
  const loadingOlderRef = useRef(false);
  const loadOlderOpRef = useRef(0);
  const unsubscribingRef = useRef(false);
  const unsubscribeOpRef = useRef(0);
  const savingCredentialsRef = useRef(false);
  const credsSaveOpRef = useRef(0);
  const credsSessionRef = useRef(0);

  activeFeedKeyRef.current = feedKey;
  activeFilterRef.current = filter;

  if (prevFeedKeyRef.current !== feedKey) {
    prevFeedKeyRef.current = feedKey;
    reloadSeqRef.current += 1;
    allFetchSeqRef.current += 1;
    credsSessionRef.current += 1;
    credsSaveOpRef.current += 1;
    refreshOpRef.current += 1;
    loadOlderOpRef.current += 1;
    unsubscribeOpRef.current += 1;
    savingCredentialsRef.current = false;
    refreshingRef.current = false;
    loadingOlderRef.current = false;
    unsubscribingRef.current = false;
    const viewCache = getHostViewCache(host);
    const cachedAll = viewCache.episodesByFeed.get(feedKey) ?? [];
    inlineUndoKeysRef.current.clear();
    setFeed(viewCache.feedsByKey.get(feedKey) ?? null);
    setSortOrder(viewCache.feedSortOrder.get(feedKey) ?? 'desc');
    setAllRows(cachedAll);
    setRows(filterCachedEpisodeRows(cachedAll, filter, inlineUndoKeysRef.current));
    setDismissedKeys(new Set());
    setLoading(!viewCache.episodesByFeed.has(feedKey));
    setRefreshing(false);
    setLoadingOlder(false);
    setUnsubscribing(false);
    setSavingCredentials(false);
    setCredsDialogOpen(false);
    setCredsError(null);
    setUsername('');
    setPassword('');
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reloadSeqRef.current += 1;
      allFetchSeqRef.current += 1;
      credsSessionRef.current += 1;
    };
  }, []);

  useEffect(() => {
    inlineUndoKeysRef.current.clear();
    setDismissedKeys(new Set());
  }, [feedKey, filter]);

  const handleSelectFilter = useCallback(
    (nextFilter: EpisodeFilter) => {
      if (nextFilter === filter) return;
      activeFilterRef.current = nextFilter;
      reloadSeqRef.current += 1;
      inlineUndoKeysRef.current.clear();
      setDismissedKeys(new Set());
      setFilter(nextFilter);
      const cachedAll = getHostViewCache(host).episodesByFeed.get(feedKey) ?? allRows;
      setRows(filterCachedEpisodeRows(cachedAll, nextFilter, inlineUndoKeysRef.current));
    },
    [allRows, feedKey, filter, host],
  );

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    const reqFeedKey = feedKey;
    const reqFilter = filter;
    const fetchFilter: EpisodeFilter =
      reqFilter === 'unplayed' && inlineUndoKeysRef.current.size > 0 ? 'all' : reqFilter;
    const allSeq = fetchFilter === 'all' ? ++allFetchSeqRef.current : 0;
    const isStale = () =>
      !mountedRef.current ||
      reloadSeqRef.current !== seq ||
      activeFeedKeyRef.current !== reqFeedKey ||
      activeFilterRef.current !== reqFilter;
    try {
      const [loadedFeed, page, latestQueue] = await Promise.all([
        host.feeds.get(reqFeedKey),
        host.episodes.list(reqFeedKey, fetchFilter),
        host.queue.list().catch(() => null),
      ]);
      if (isStale()) return;

      const viewCache = getHostViewCache(host);
      if (latestQueue !== null) {
        viewCache.queueRows = latestQueue;
        viewCache.queueLoaded = true;
      }
      const nextFeedsByKey = new Map(viewCache.feedsByKey);
      nextFeedsByKey.set(reqFeedKey, loadedFeed);
      viewCache.feedsByKey = nextFeedsByKey;
      if (viewCache.feeds.some((f) => f.feedKey === reqFeedKey)) {
        viewCache.feeds = viewCache.feeds.map((f) => (f.feedKey === reqFeedKey ? loadedFeed : f));
      }

      if (fetchFilter === 'all') {
        if (allFetchSeqRef.current === allSeq) {
          viewCache.episodesByFeed.set(reqFeedKey, page.items);
          setAllRows(page.items);
          if (viewCache.feedsLoaded) {
            const derived = recomputeHostTimelineAndDownloads(
              host,
              viewCache.feeds,
              viewCache.episodesByFeed,
              undefined,
              activeEpisodeKeyRef.current,
            );
            viewCache.timelineItems = derived.timelineItems;
            viewCache.downloadedCount = derived.downloadedCount;
            viewCache.downloadedItems = derived.downloadedItems;
          }
        }
      } else {
        const existingAll = viewCache.episodesByFeed.get(reqFeedKey);
        if (existingAll) {
          const updatedByKey = new Map(page.items.map((r) => [r.episode.episodeKey, r]));
          const mergedAll = existingAll.map((r) => updatedByKey.get(r.episode.episodeKey) ?? r);
          viewCache.episodesByFeed.set(reqFeedKey, mergedAll);
          setAllRows(mergedAll);
        }
        const bgAllSeq = ++allFetchSeqRef.current;
        void host.episodes
          .list(reqFeedKey, 'all')
          .then((allPage) => {
            if (
              !mountedRef.current ||
              activeFeedKeyRef.current !== reqFeedKey ||
              allFetchSeqRef.current !== bgAllSeq
            ) {
              return;
            }
            const c = getHostViewCache(host);
            c.episodesByFeed.set(reqFeedKey, allPage.items);
            setAllRows(allPage.items);
            if (c.feedsLoaded) {
              const derived = recomputeHostTimelineAndDownloads(
                host,
                c.feeds,
                c.episodesByFeed,
                undefined,
                activeEpisodeKeyRef.current,
              );
              c.timelineItems = derived.timelineItems;
              c.downloadedCount = derived.downloadedCount;
              c.downloadedItems = derived.downloadedItems;
            }
          })
          .catch(() => undefined);
      }

      const nextRows =
        reqFilter === 'unplayed' && fetchFilter === 'all'
          ? page.items.filter(
              (r) =>
                r.progress?.state !== 'PLAYED' ||
                inlineUndoKeysRef.current.has(r.episode.episodeKey),
            )
          : page.items;
      setFeed(loadedFeed);
      setRows(nextRows);
      setLoading(false);
      preloadArtworkUrls(
        [
          loadedFeed.imageUrl,
          ...page.items.slice(0, 24).map((item) => item.episode.imageUrl),
        ],
        shouldUseImageProxy(host.info.platform),
      );
    } catch {
      if (isStale()) return;
      // ignore if unsubscribed mid-flight
      setLoading(false);
    }
  }, [feedKey, filter, host]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const shouldReloadList = useListReloadFilter(() => {
    void reload();
  });

  useHostEvents((ev) => {
    if (ev.type === 'download-updated') {
      // Progress-only samples (`RUNNING -> RUNNING`) update `downloadProgressByKey` in O(1);
      // real transitions patch every cached slice and re-query IndexedDB.
      if (shouldReloadList(ev)) {
        applyDownloadStateToViewCache(host, ev.episodeKey, ev.state, undefined, ev.progress);
        void reload();
      } else {
        applyDownloadProgressToViewCache(host, ev.episodeKey, ev.state, ev.progress);
      }
      return;
    }
    if (
      ev.type === 'feeds-changed' ||
      (ev.type === 'episodes-changed' && ev.feedKey === feedKey) ||
      ev.type === 'progress-changed' ||
      ev.type === 'queue-changed'
    ) {
      // Skip the playing episode's 5 s checkpoints (deferred until playback pauses).
      if (shouldReloadList(ev)) void reload();
    }
  });

  const handleRefresh = async () => {
    if (refreshingRef.current) return;
    const reqFeedKey = feedKey;
    const opId = ++refreshOpRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await host.feeds.refresh(reqFeedKey);
      if (!mountedRef.current || activeFeedKeyRef.current !== reqFeedKey) return;
      await reload();
    } catch (err) {
      if (mountedRef.current && activeFeedKeyRef.current === reqFeedKey) {
        showSnackbar(extractErrorMessage(err, t('detail.refreshFailed')), {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      if (refreshOpRef.current === opId) {
        refreshingRef.current = false;
        if (mountedRef.current) {
          setRefreshing(false);
        }
      }
    }
  };

  const handleLoadOlder = async () => {
    if (loadingOlderRef.current) return;
    const reqFeedKey = feedKey;
    const opId = ++loadOlderOpRef.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      await host.feeds.loadOlder(reqFeedKey);
      if (!mountedRef.current || activeFeedKeyRef.current !== reqFeedKey) return;
      await reload();
    } catch (err) {
      if (mountedRef.current && activeFeedKeyRef.current === reqFeedKey) {
        showSnackbar(extractErrorMessage(err, t('detail.loadOlderFailed')), {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      if (loadOlderOpRef.current === opId) {
        loadingOlderRef.current = false;
        if (mountedRef.current) {
          setLoadingOlder(false);
        }
      }
    }
  };

  const handleUnsubscribe = async () => {
    if (unsubscribingRef.current) return;
    const reqFeedKey = feedKey;
    const title = feed?.title ?? feed?.url ?? '';
    const opId = ++unsubscribeOpRef.current;
    unsubscribingRef.current = true;
    setUnsubscribing(true);
    try {
      await host.feeds.unsubscribe(reqFeedKey);
      if (!mountedRef.current || activeFeedKeyRef.current !== reqFeedKey) return;
      showSnackbar(t('subs.unsubscribedSnack', { title }));
      dispatchBackNavigation();
    } catch (err) {
      if (mountedRef.current && activeFeedKeyRef.current === reqFeedKey) {
        showSnackbar(extractErrorMessage(err, t('subs.unsubscribeFailed')), {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      if (unsubscribeOpRef.current === opId) {
        unsubscribingRef.current = false;
        if (mountedRef.current) {
          setUnsubscribing(false);
        }
      }
    }
  };

  const openCredsDialog = () => {
    credsSessionRef.current += 1;
    setCredsError(null);
    setCredsDialogOpen(true);
  };

  const closeCredsDialog = () => {
    credsSessionRef.current += 1;
    setCredsDialogOpen(false);
    setCredsError(null);
  };

  const handleSaveCredentials = async () => {
    if (savingCredentialsRef.current) return;
    const reqFeedKey = feedKey;
    const session = credsSessionRef.current;
    const opId = ++credsSaveOpRef.current;
    const creds = username.trim() ? { username: username.trim(), password } : null;
    savingCredentialsRef.current = true;
    setSavingCredentials(true);
    setCredsError(null);
    try {
      try {
        await host.feeds.setCredentials(reqFeedKey, creds);
      } catch (err) {
        const msg = extractErrorMessage(err, t('detail.saveCredentialsFailed'));
        if (mountedRef.current && activeFeedKeyRef.current === reqFeedKey) {
          if (session === credsSessionRef.current) {
            setCredsError(msg);
          }
          showSnackbar(msg, {
            tone: 'error',
            durationMs: ERROR_SNACKBAR_DURATION_MS,
          });
        }
        return;
      }
      if (!mountedRef.current || activeFeedKeyRef.current !== reqFeedKey) return;
      if (session === credsSessionRef.current) {
        setCredsDialogOpen(false);
      }
      await handleRefresh();
    } finally {
      if (credsSaveOpRef.current === opId) {
        savingCredentialsRef.current = false;
        if (mountedRef.current) {
          setSavingCredentials(false);
        }
      }
    }
  };

  const handleToggleExcludeFromTimeline = async () => {
    if (!feed || !feed.subscribed) return;
    const prevFeed = feed;
    const nextExcluded = !feed.excludeFromTimeline;
    const { excludeFromTimeline: _omitEx, ...feedBase } = feed;
    void _omitEx;
    const patchedFeed: Feed = {
      ...feedBase,
      ...(nextExcluded ? { excludeFromTimeline: true } : {}),
    };
    const applyFeedState = (targetFeed: Feed) => {
      setFeed(targetFeed);
      const viewCache = getHostViewCache(host);
      const nextFeedsByKey = new Map(viewCache.feedsByKey);
      nextFeedsByKey.set(feedKey, targetFeed);
      viewCache.feedsByKey = nextFeedsByKey;
      if (viewCache.feeds.some((f) => f.feedKey === feedKey)) {
        viewCache.feeds = viewCache.feeds.map((f) => (f.feedKey === feedKey ? targetFeed : f));
      }
      if (viewCache.feedsLoaded) {
        const derived = recomputeHostTimelineAndDownloads(
          host,
          viewCache.feeds,
          viewCache.episodesByFeed,
          undefined,
          activeEpisodeKeyRef.current,
        );
        viewCache.timelineItems = derived.timelineItems;
        viewCache.downloadedCount = derived.downloadedCount;
        viewCache.downloadedItems = derived.downloadedItems;
      }
    };

    applyFeedState(patchedFeed);

    try {
      await host.feeds.setExcludeFromTimeline(feedKey, nextExcluded);
      showSnackbar(
        nextExcluded ? t('subs.excludedFromTimelineSnack') : t('subs.includedInTimelineSnack'),
      );
    } catch {
      applyFeedState(prevFeed);
    } finally {
      await reload().catch(() => undefined);
    }
  };

  const plainDesc = stripHtmlToText(feed?.description);
  const allowDownloads = Boolean(host.info.capabilities.downloads && feed?.kind !== 'LOCAL');
  const filteredVisibleRows = rows.filter((r) => !dismissedKeys.has(r.episode.episodeKey));
  const visibleRows =
    sortOrder === 'asc' ? [...filteredVisibleRows].reverse() : filteredVisibleRows;
  const {
    limit: displayLimit,
    hasMore: hasMoreRows,
    sentinelRef,
    loadMore: loadMoreRows,
  } = useProgressiveLimit(
    DETAIL_PAGE_SIZE,
    `${feedKey}|${filter}|${sortOrder}`,
    visibleRows.length,
  );

  // Stable row callbacks so memoized `EpisodeRow`s skip re-rendering unchanged rows.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const handleRowStartInlineRemove = useCallback((epKey: EpisodeKey) => {
    inlineUndoKeysRef.current.add(epKey);
  }, []);
  const handleRowRemove = useCallback((epKey: EpisodeKey) => {
    inlineUndoKeysRef.current.delete(epKey);
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      next.add(epKey);
      return next;
    });
  }, []);
  const handleRowUndoRemove = useCallback((epKey: EpisodeKey) => {
    inlineUndoKeysRef.current.delete(epKey);
    setDismissedKeys((prev) => {
      if (!prev.has(epKey)) return prev;
      const next = new Set(prev);
      next.delete(epKey);
      return next;
    });
  }, []);
  const handleRowChanged = useCallback(() => {
    void reloadRef.current();
  }, []);

  const menuItems: MenuEntry[] = [
    ...(downloadedCount > 0
      ? [
          {
            key: 'manage-downloads',
            label: t('subs.manageDownloads', { count: downloadedCount }),
            icon: 'downloaded' as const,
            testId: 'detail-manage-downloads',
            onSelect: () => openDownloads(),
          },
        ]
      : []),
    {
      key: 'refresh',
      label: t('common.refresh'),
      icon: 'refresh',
      disabled: refreshing,
      testId: 'detail-menu-refresh',
      onSelect: () => {
        void handleRefresh();
      },
    },
    ...(feed?.subscribed
      ? [
          {
            key: 'toggle-timeline',
            label: feed.excludeFromTimeline
              ? t('subs.includeInTimeline')
              : t('subs.excludeFromTimeline'),
            icon: (feed.excludeFromTimeline ? 'visibility' : 'visibilityOff') as 'visibility' | 'visibilityOff',
            testId: 'detail-menu-toggle-timeline',
            onSelect: () => {
              void handleToggleExcludeFromTimeline();
            },
          },
        ]
      : []),
    ...(feed?.link
      ? [
          {
            key: 'website',
            label: t('detail.visitWebsite'),
            icon: 'openExternal' as const,
            testId: 'detail-menu-website',
            onSelect: () => {
              if (feed.link) void host.files.openExternal(feed.link);
            },
          },
        ]
      : []),
    ...(feed?.kind === 'RSS'
      ? [
          {
            key: 'credentials',
            label: t('detail.setCredentials'),
            icon: 'lock' as const,
            testId: 'detail-menu-credentials',
            onSelect: openCredsDialog,
          },
        ]
      : []),
    {
      key: 'copy-url',
      label: t('subs.copyUrl'),
      icon: 'link',
      testId: 'detail-menu-copy-url',
      onSelect: () => {
        if (!feed) return;
        void copyTextToClipboard(feed.url).then((copied) => {
          if (copied) {
            showSnackbar(t('common.copied'));
          } else {
            showSnackbar(t('common.copyFailed'), { tone: 'error', durationMs: 4000 });
          }
        });
      },
    },
    {
      key: 'unsubscribe',
      label: t('subs.unsubscribe'),
      icon: 'delete',
      disabled: unsubscribing,
      testId: 'detail-menu-unsubscribe',
      onSelect: () => {
        void handleUnsubscribe();
      },
    },
  ];

  return (
    <div className="m-page" data-testid="podcast-detail-screen">
      <header className="m-appbar">
        <IconButton
          icon="back"
          label={t('common.back')}
          data-testid="detail-back-btn"
          onClick={() => dispatchBackNavigation()}
        />
        <h1 className="m-appbar__title">{feed?.title ?? ''}</h1>
        <Menu label={t('common.more')} items={menuItems} testId="detail-overflow-btn" />
      </header>

      {feed && (
        <section className="m-feed-hero">
          <ArtworkImage
            src={feed.imageUrl}
            allowProxyFallback={shouldUseImageProxy(host.info.platform)}
            className="m-feed-hero__cover"
            placeholder={
              <ArtworkPlaceholder
                title={feed.title ?? feed.url}
                size="lg"
                className="m-feed-hero__cover"
                iconSize={32}
              />
            }
          />
          <div className="m-feed-hero__info">
            <div style={{ font: 'var(--md-sys-typescale-title-medium)' }}>{feed.title ?? feed.url}</div>
            {feed.author && <div className="m-feed-hero__author">{feed.author}</div>}
            {feed.excludeFromTimeline && (
              <div>
                <span
                  className="m-pill-badge"
                  data-testid="detail-excluded-badge"
                  style={{ gap: 4, padding: '2px 8px' }}
                >
                  <Icon name="visibilityOff" size={14} />
                  <span>{t('subs.excludedFromTimelineBadge')}</span>
                </span>
              </div>
            )}
            {plainDesc && (
              <div>
                <p
                  className={cx('m-feed-hero__desc', !descExpanded && 'is-clamped')}
                  onClick={() => setDescExpanded((v) => !v)}
                  style={{ cursor: 'pointer' }}
                >
                  {plainDesc}
                </p>
                {plainDesc.length > 140 && (
                  <button
                    type="button"
                    className="m-btn m-btn--text"
                    style={{ minHeight: 28, padding: '0 4px' }}
                    onClick={() => setDescExpanded((v) => !v)}
                  >
                    {descExpanded ? t('detail.collapseDesc') : t('detail.expandDesc')}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      <div className="m-chips" role="tablist" aria-label={t('detail.episodeFilterLabel')}>
        <Chip
          selected={filter === 'all'}
          testId="filter-chip-all"
          onClick={() => handleSelectFilter('all')}
        >
          {t('detail.filterAll')}
        </Chip>
        <Chip
          selected={filter === 'unplayed'}
          testId="filter-chip-unplayed"
          onClick={() => handleSelectFilter('unplayed')}
        >
          {t('detail.filterUnplayed')}
        </Chip>
        <Chip
          selected={filter === 'downloaded'}
          testId="filter-chip-downloaded"
          onClick={() => handleSelectFilter('downloaded')}
        >
          {t('detail.filterDownloaded')}
        </Chip>
        <IconButton
          icon={sortOrder === 'desc' ? 'sortDesc' : 'sortAsc'}
          label={sortOrder === 'desc' ? t('detail.sortDescLabel') : t('detail.sortAscLabel')}
          data-testid="detail-sort-order-btn"
          data-sort-order={sortOrder}
          style={{ marginLeft: 'auto' }}
          onClick={() => {
            setSortOrder((prev) => {
              const next: EpisodeSortOrder = prev === 'desc' ? 'asc' : 'desc';
              getHostViewCache(host).feedSortOrder.set(feedKey, next);
              return next;
            });
          }}
        />
      </div>

      {!loading && visibleRows.length === 0 ? (
        <div className="m-empty" data-testid="detail-empty">
          {t('detail.noEpisodes')}
        </div>
      ) : visibleRows.length > 0 ? (
        <div className="m-episode-list" data-testid="detail-episode-list">
          {visibleRows.slice(0, displayLimit).map((r) => (
            <EpisodeRow
              key={r.episode.episodeKey}
              row={r}
              feedTitle={feed?.title ?? feed?.url}
              feedImageUrl={feed?.imageUrl}
              allowDownloads={allowDownloads}
              onStartInlineRemove={handleRowStartInlineRemove}
              onRemove={handleRowRemove}
              onUndoRemove={handleRowUndoRemove}
              onChanged={handleRowChanged}
            />
          ))}
          {hasMoreRows && (
            <div
              ref={sentinelRef}
              aria-hidden="true"
              className="m-list-sentinel"
              data-testid="detail-list-sentinel"
            />
          )}
        </div>
      ) : null}

      {hasMoreRows && (
        <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 10 }}>
          <Button variant="tonal" data-testid="detail-load-more" onClick={loadMoreRows}>
            {t('subs.loadMoreTimeline')}
          </Button>
        </div>
      )}

      {feed?.nextPageUrl && (
        <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 8 }}>
          <Button
            variant="tonal"
            disabled={loadingOlder}
            data-testid="detail-load-older-btn"
            onClick={() => {
              void handleLoadOlder();
            }}
          >
            {loadingOlder ? t('detail.loadingOlder') : t('detail.loadOlder')}
          </Button>
        </div>
      )}

      <Dialog
        open={credsDialogOpen}
        onClose={closeCredsDialog}
        title={t('detail.setCredentials')}
        testId="detail-credentials-dialog"
        actions={
          <>
            <Button
              variant="text"
              data-testid="detail-credentials-cancel-btn"
              onClick={closeCredsDialog}
            >
              {t('common.cancel')}
            </Button>
            <Button
              disabled={savingCredentials}
              data-testid="detail-credentials-save-btn"
              onClick={() => {
                void handleSaveCredentials();
              }}
            >
              {t('common.save')}
            </Button>
          </>
        }
      >
        <p style={{ margin: 0, color: 'var(--md-sys-color-on-surface-variant)' }}>
          {t('preview.authHint')}
        </p>
        {credsError && (
          <div className="m-error-banner" role="alert" data-testid="detail-credentials-error">
            {credsError}
          </div>
        )}
        <label className="m-field">
          <span className="m-field__label">{t('preview.username')}</span>
          <input
            className="m-field__input"
            type="text"
            data-testid="detail-credentials-username-input"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              if (credsError) setCredsError(null);
            }}
          />
        </label>
        <label className="m-field">
          <span className="m-field__label">{t('preview.password')}</span>
          <input
            className="m-field__input"
            type="password"
            data-testid="detail-credentials-password-input"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (credsError) setCredsError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void handleSaveCredentials();
              }
            }}
          />
        </label>
      </Dialog>
    </div>
  );
}
