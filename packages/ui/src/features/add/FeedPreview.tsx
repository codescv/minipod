/**
 * Feed Preview screen (`DESIGN.md` §4.2 + `v0.1.5`):
 * 1. Inline HTTP 401 Basic Auth username/password retry prompt (`authChallenge`).
 * 2. Multi-feed HTML `<link rel="alternate">` radio selector (`choices`).
 * 3. Full feed preview with `[ Subscribe ]` AND direct tap-to-play episode streaming + long-press / swipe-left queue gestures.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type {
  DiscoveredFeedLink,
  EpisodeKey,
  FeedPreview as FeedPreviewModel,
  ParsedEpisode,
} from '@minipod/core';
import { dispatchBackNavigation } from '../../app/back';
import { useRouteStore } from '../../app/routes';
import {
  ArtworkImage,
  ArtworkPlaceholder,
  Button,
  ContextMenu,
  cx,
  Icon,
  IconButton,
  shouldUseImageProxy,
  type MenuEntry,
} from '../../components/m3';
import { useRowGestures } from '../../hooks/useRowGestures';
import { useHost } from '../../host/HostContext';
import { useHostEvents } from '../../host/useHostEvents';
import { useLocale, useT } from '../../i18n';
import { ERROR_SNACKBAR_DURATION_MS, extractErrorMessage } from '../../lib/errors';
import { formatHumanDuration, formatShortDate, stripHtmlToText } from '../../lib/format';
import { deriveEpisodeKey } from '../../lib/identity';
import { usePlayerState } from '../../player/usePlayer';
import { useProgressiveLimit } from '../../hooks/useProgressiveLimit';
import { INLINE_UNDO_DURATION_MS, showSnackbar, useSnackbarStore } from '../../stores/snackbar';

export interface FeedPreviewScreenProps {
  readonly url: string;
  readonly preview?: FeedPreviewModel | undefined;
  readonly authChallenge?: { readonly url: string; readonly realm?: string | undefined } | undefined;
  readonly choices?: { readonly pageUrl: string; readonly items: readonly DiscoveredFeedLink[] } | undefined;
}

/** Preview episodes mounted on frame 0; the IntersectionObserver sentinel adds this many per step. */
export const PREVIEW_PAGE_SIZE = 60;

export function FeedPreview({ url, preview, authChallenge, choices }: FeedPreviewScreenProps) {
  const host = useHost();
  const locale = useLocale();
  const t = useT();
  const allowProxy = shouldUseImageProxy(host.info.platform);

  const openPodcastDetail = useRouteStore((s) => s.openPodcastDetail);
  const replaceFeedPreview = useRouteStore((s) => s.replaceFeedPreview);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [choiceError, setChoiceError] = useState<string | null>(null);
  const [subscribeError, setSubscribeError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedChoiceUrl, setSelectedChoiceUrl] = useState(choices?.items[0]?.url ?? '');
  const [resolvingBareUrl, setResolvingBareUrl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);
  const [queuedKeys, setQueuedKeys] = useState<ReadonlySet<EpisodeKey>>(() => new Set());
  const actionInFlightRef = useRef(false);
  const routeSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const previewEpisodeCount = preview?.parsed.episodes.length ?? 0;
  const {
    limit: displayLimit,
    hasMore: hasMoreEpisodes,
    sentinelRef,
    loadMore: loadMoreEpisodes,
  } = useProgressiveLimit(PREVIEW_PAGE_SIZE, preview?.feedKey ?? url, previewEpisodeCount);

  const loadQueuedKeys = useCallback(async () => {
    try {
      const list = await host.queue.list();
      setQueuedKeys(new Set(list.map((r) => r.episode.episodeKey)));
    } catch {
      // ignore
    }
  }, [host]);

  useEffect(() => {
    void loadQueuedKeys();
  }, [loadQueuedKeys, preview?.feedKey]);

  useHostEvents((ev) => {
    if (ev.type === 'queue-changed') {
      void loadQueuedKeys();
    }
  });

  useEffect(() => {
    routeSessionRef.current += 1;
    setSubscribeError(null);
    setChoiceError(null);
    setLoadError(null);
    setAuthError(null);
  }, [url, preview?.previewId, authChallenge?.url, choices?.pageUrl]);

  useEffect(() => {
    setUsername('');
    setPassword('');
    setAuthError(null);
  }, [authChallenge?.url]);

  useEffect(() => {
    if (choices?.items[0]) {
      setSelectedChoiceUrl(choices.items[0].url);
    }
  }, [choices]);

  // If navigated with only a bare URL, resolve it automatically
  useEffect(() => {
    if (preview || authChallenge || choices) {
      setResolvingBareUrl(false);
      return;
    }
    let alive = true;
    setResolvingBareUrl(true);
    setLoadError(null);
    void host.feeds
      .preview(url)
      .then((res) => {
        if (!alive) return;
        if (res.kind === 'feed') {
          replaceFeedPreview({ url: res.preview.url, preview: res.preview });
        } else if (res.kind === 'auth-required') {
          replaceFeedPreview({
            url: res.url,
            authChallenge: {
              url: res.url,
              ...(res.realm !== undefined ? { realm: res.realm } : {}),
            },
          });
        } else if (res.kind === 'choices') {
          replaceFeedPreview({
            url: res.pageUrl,
            choices: { pageUrl: res.pageUrl, items: res.choices },
          });
        }
      })
      .catch((err) => {
        if (alive) {
          const msg = extractErrorMessage(err, tRef.current('preview.openFeedFailed'));
          setLoadError(msg);
          showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
        }
      })
      .finally(() => {
        if (alive) setResolvingBareUrl(false);
      });
    return () => {
      alive = false;
    };
  }, [url, preview, authChallenge, choices, host, replaceFeedPreview]);

  const handleAuthRetry = async () => {
    if (!authChallenge || !username.trim() || actionInFlightRef.current) return;
    const session = routeSessionRef.current;
    actionInFlightRef.current = true;
    setBusy(true);
    setAuthError(null);
    try {
      const creds = { username: username.trim(), password };
      const res = await host.feeds.preview(authChallenge.url, creds);
      if (!mountedRef.current || session !== routeSessionRef.current) return;
      if (res.kind === 'feed') {
        await host.feeds.setCredentials(res.preview.feedKey, creds).catch(() => undefined);
        if (!mountedRef.current || session !== routeSessionRef.current) return;
        replaceFeedPreview({ url: res.preview.url, preview: res.preview });
      } else if (res.kind === 'auth-required') {
        setAuthError(t('preview.authTitle'));
      } else if (res.kind === 'choices') {
        replaceFeedPreview({
          url: res.pageUrl,
          choices: { pageUrl: res.pageUrl, items: res.choices },
        });
      }
    } catch (err) {
      if (mountedRef.current && session === routeSessionRef.current) {
        setAuthError(extractErrorMessage(err, t('preview.openFeedFailed')));
      }
    } finally {
      actionInFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleOpenChoice = async () => {
    if (!selectedChoiceUrl || actionInFlightRef.current) return;
    const session = routeSessionRef.current;
    actionInFlightRef.current = true;
    setBusy(true);
    setChoiceError(null);
    try {
      const res = await host.feeds.preview(selectedChoiceUrl);
      if (!mountedRef.current || session !== routeSessionRef.current) return;
      if (res.kind === 'feed') {
        replaceFeedPreview({ url: res.preview.url, preview: res.preview });
      } else if (res.kind === 'auth-required') {
        replaceFeedPreview({
          url: res.url,
          authChallenge: {
            url: res.url,
            ...(res.realm !== undefined ? { realm: res.realm } : {}),
          },
        });
      } else if (res.kind === 'choices') {
        replaceFeedPreview({
          url: res.pageUrl,
          choices: { pageUrl: res.pageUrl, items: res.choices },
        });
      }
    } catch (err) {
      const msg = extractErrorMessage(err, t('preview.openFeedFailed'));
      if (mountedRef.current && session === routeSessionRef.current) {
        setChoiceError(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
      }
    } finally {
      actionInFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleSubscribe = async () => {
    if (!preview || actionInFlightRef.current) return;
    if (preview.alreadySubscribed) {
      openPodcastDetail(preview.feedKey);
      return;
    }
    const session = routeSessionRef.current;
    actionInFlightRef.current = true;
    setBusy(true);
    setSubscribeError(null);
    try {
      const feed = await host.feeds.subscribe(preview.previewId);
      if (mountedRef.current && session === routeSessionRef.current) {
        openPodcastDetail(feed.feedKey);
      }
    } catch (err) {
      const msg = extractErrorMessage(err, t('preview.subscribeFailed'));
      if (mountedRef.current && session === routeSessionRef.current) {
        setSubscribeError(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
      }
    } finally {
      actionInFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const plainDesc = stripHtmlToText(preview?.parsed.description);

  return (
    <div className="m-page" data-testid="feed-preview-screen">
      <header className="m-appbar">
        <IconButton
          icon="back"
          label={t('common.back')}
          data-testid="preview-back-btn"
          onClick={() => dispatchBackNavigation()}
        />
        <h1 className="m-appbar__title">{preview?.parsed.title ?? t('preview.title')}</h1>
      </header>

      {/* Mode 1: HTTP 401 Basic Auth inline prompt */}
      {authChallenge && (
        <section
          className="m-radio-card is-selected"
          style={{ maxWidth: 480 }}
          data-testid="preview-auth-form"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Icon name="lock" size={22} />
            <div style={{ font: 'var(--md-sys-typescale-title-medium)' }}>
              {t('preview.authTitle')}
            </div>
          </div>
          {authChallenge.realm && (
            <div style={{ font: 'var(--md-sys-typescale-label-medium)', color: 'var(--md-sys-color-on-surface-variant)' }}>
              Realm: {authChallenge.realm}
            </div>
          )}
          <div style={{ font: 'var(--md-sys-typescale-body-small)', color: 'var(--md-sys-color-on-surface-variant)' }}>
            {t('preview.authHint')}
          </div>
          {authError && (
            <div className="m-error-banner" role="alert" data-testid="preview-auth-error">
              {authError}
            </div>
          )}
          <label className="m-field">
            <span className="m-field__label">{t('preview.username')}</span>
            <input
              className="m-field__input"
              type="text"
              data-testid="preview-auth-username"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                if (authError) setAuthError(null);
              }}
            />
          </label>
          <label className="m-field">
            <span className="m-field__label">{t('preview.password')}</span>
            <input
              className="m-field__input"
              type="password"
              data-testid="preview-auth-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (authError) setAuthError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleAuthRetry();
                }
              }}
            />
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button
              disabled={!username.trim() || busy}
              data-testid="preview-auth-retry-btn"
              onClick={() => {
                void handleAuthRetry();
              }}
            >
              {t('common.retry')}
            </Button>
          </div>
        </section>
      )}

      {/* Mode 2: Multi-feed HTML discovery radio selector */}
      {choices && (
        <section
          className="m-radio-card"
          style={{ maxWidth: 560 }}
          data-testid="preview-choices-card"
        >
          <div style={{ font: 'var(--md-sys-typescale-title-medium)' }}>
            {t('preview.choicesTitle')}
          </div>
          <div style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            {t('preview.choicesHint')}
          </div>
          {choiceError && (
            <div className="m-error-banner" role="alert" data-testid="preview-choice-error">
              {choiceError}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {choices.items.map((item, idx) => (
              <label
                key={item.url}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '8px 10px',
                  borderRadius: 8,
                  cursor: 'pointer',
                  background:
                    selectedChoiceUrl === item.url
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'transparent',
                }}
                data-testid={`preview-choice-row-${idx}`}
              >
                <input
                  type="radio"
                  name="feed-choice"
                  checked={selectedChoiceUrl === item.url}
                  disabled={busy}
                  data-testid={`preview-choice-radio-${idx}`}
                  onChange={() => {
                    if (actionInFlightRef.current) return;
                    setSelectedChoiceUrl(item.url);
                    setChoiceError(null);
                  }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ font: 'var(--md-sys-typescale-title-small)' }}>
                    {item.title ?? item.url}
                  </div>
                  <div
                    style={{
                      font: 'var(--md-sys-typescale-body-small)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.url}
                  </div>
                </div>
                <span className="m-pill-badge">
                  {item.type === 'application/atom+xml' ? 'Atom' : 'RSS'}
                </span>
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button
              disabled={!selectedChoiceUrl || busy}
              data-testid="preview-open-choice-btn"
              onClick={() => {
                void handleOpenChoice();
              }}
            >
              {t('preview.openSelected')}
            </Button>
          </div>
        </section>
      )}

      {/* Mode 3: Resolved Feed Preview */}
      {preview && (
        <>
          <section className="m-feed-hero">
            <ArtworkImage
              src={preview.parsed.imageUrl}
              allowProxyFallback={allowProxy}
              className="m-feed-hero__cover"
              placeholder={
                <ArtworkPlaceholder
                  title={preview.parsed.title ?? preview.url}
                  size="lg"
                  className="m-feed-hero__cover"
                  iconSize={32}
                />
              }
            />
            <div className="m-feed-hero__info">
              <div style={{ font: 'var(--md-sys-typescale-title-medium)' }}>
                {preview.parsed.title ?? preview.url}
              </div>
              {preview.parsed.author && (
                <div className="m-feed-hero__author">{preview.parsed.author}</div>
              )}
              <div style={{ font: 'var(--md-sys-typescale-label-medium)', color: 'var(--md-sys-color-on-surface-variant)' }}>
                {t('preview.episodeCount', { count: preview.episodeCount })}
              </div>
              <div style={{ paddingTop: 4 }}>
                <Button
                  icon={preview.alreadySubscribed ? 'check' : 'add'}
                  disabled={busy}
                  data-testid="preview-subscribe-btn"
                  onClick={() => {
                    void handleSubscribe();
                  }}
                >
                  {preview.alreadySubscribed ? t('preview.subscribedOpen') : t('preview.subscribe')}
                </Button>
              </div>
            </div>
          </section>

          {subscribeError && (
            <div className="m-error-banner" role="alert" data-testid="preview-subscribe-error">
              {subscribeError}
            </div>
          )}

          {plainDesc && (
            <p
              className={cx('m-feed-hero__desc', !descExpanded && 'is-clamped')}
              onClick={() => setDescExpanded((v) => !v)}
              style={{ cursor: 'pointer' }}
            >
              {plainDesc}
            </p>
          )}

          <div className="m-episode-list" data-testid="preview-episode-list">
            {preview.parsed.episodes.slice(0, displayLimit).map((ep, idx) => {
              const epKey = deriveEpisodeKey(preview.feedKey, ep.identity);
              return (
                <PreviewEpisodeRow
                  key={ep.identity}
                  idx={idx}
                  preview={preview}
                  ep={ep}
                  epKey={epKey}
                  inQueue={queuedKeys.has(epKey)}
                  locale={locale}
                  allowProxy={allowProxy}
                  onQueueChanged={loadQueuedKeys}
                />
              );
            })}
            {hasMoreEpisodes && (
              <div
                ref={sentinelRef}
                aria-hidden="true"
                className="m-list-sentinel"
                data-testid="preview-list-sentinel"
              />
            )}
          </div>
          {hasMoreEpisodes && (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 10 }}>
              <Button variant="tonal" data-testid="preview-load-more" onClick={loadMoreEpisodes}>
                {t('subs.loadMoreTimeline')}
              </Button>
            </div>
          )}
        </>
      )}

      {resolvingBareUrl && !preview && !authChallenge && !choices && (
        <div className="m-empty">{t('common.loading')}</div>
      )}

      {!resolvingBareUrl && loadError && !preview && !authChallenge && !choices && (
        <div className="m-error-banner" role="alert" data-testid="preview-load-error">
          {loadError}
        </div>
      )}
    </div>
  );
}

const PreviewEpisodeRow = memo(function PreviewEpisodeRow({
  idx,
  preview,
  ep,
  epKey,
  inQueue,
  locale,
  allowProxy,
  onQueueChanged,
}: {
  readonly idx: number;
  readonly preview: FeedPreviewModel;
  readonly ep: ParsedEpisode;
  readonly epKey: EpisodeKey;
  readonly inQueue: boolean;
  readonly locale: string;
  readonly allowProxy: boolean;
  readonly onQueueChanged: () => Promise<void>;
}) {
  const host = useHost();
  const t = useT();
  // Low-frequency player state: never re-render on playback position ticks.
  const player = usePlayerState();
  const [ctxPos, setCtxPos] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const [inlineUndo, setInlineUndo] = useState(false);
  const inlineUndoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearInlineUndoTimer = useCallback(() => {
    if (inlineUndoTimerRef.current !== null) {
      clearTimeout(inlineUndoTimerRef.current);
      inlineUndoTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearInlineUndoTimer, [clearInlineUndoTimer]);

  const isCurrent = player.episode?.episodeKey === epKey;
  const isPlaying = isCurrent && player.playing;
  const dateStr = formatShortDate(ep.pubDate, locale);
  const durStr = formatHumanDuration(ep.durationMs, locale);

  const handlePlay = () => {
    if (isCurrent) {
      void player.togglePlayPause();
    } else {
      void player.playPreviewEpisode(preview, ep);
    }
  };

  const handlePlayNext = async () => {
    try {
      await host.queue.playNext(epKey);
      await onQueueChanged();
      // v0.1.40: silent — no pop-up snackbar when adding to the queue head.
    } catch (err) {
      showSnackbar(extractErrorMessage(err, t('preview.openFeedFailed')), {
        tone: 'error',
        durationMs: ERROR_SNACKBAR_DURATION_MS,
      });
    }
  };

  const handleSwipePlayNext = async () => {
    try {
      useSnackbarStore.getState().clear();
      clearInlineUndoTimer();
      await host.queue.playNext(epKey);
      await onQueueChanged();
      setInlineUndo(true);
      inlineUndoTimerRef.current = setTimeout(() => {
        inlineUndoTimerRef.current = null;
        setInlineUndo(false);
      }, INLINE_UNDO_DURATION_MS);
    } catch (err) {
      showSnackbar(extractErrorMessage(err, t('preview.openFeedFailed')), {
        tone: 'error',
        durationMs: ERROR_SNACKBAR_DURATION_MS,
      });
    }
  };

  const handleRunInlineUndo = async () => {
    clearInlineUndoTimer();
    setInlineUndo(false);
    try {
      await host.queue.remove(epKey);
      await onQueueChanged();
    } catch (err) {
      showSnackbar(extractErrorMessage(err, t('preview.openFeedFailed')), {
        tone: 'error',
        durationMs: ERROR_SNACKBAR_DURATION_MS,
      });
    }
  };

  const handleToggleQueue = async () => {
    try {
      if (inQueue) {
        await host.queue.remove(epKey);
      } else {
        // v0.1.40: silent — no pop-up snackbar when adding to the queue.
        await host.queue.add(epKey);
      }
      await onQueueChanged();
    } catch (err) {
      showSnackbar(extractErrorMessage(err, t('preview.openFeedFailed')), {
        tone: 'error',
        durationMs: ERROR_SNACKBAR_DURATION_MS,
      });
    }
  };

  const { swipeOffsetX, swipeDirection, swipeArmed, handlers } = useRowGestures({
    onTap: handlePlay,
    onContext: (x, y) => setCtxPos({ x, y }),
    onSwipeLeft: () => {
      void handleSwipePlayNext();
    },
  });

  // Only built while the context menu is open.
  const buildMenuItems = (): MenuEntry[] => [
    {
      key: 'play-next',
      label: t('detail.playNext'),
      icon: 'playlistAdd',
      testId: `preview-ep-play-next-${idx}`,
      onSelect: () => {
        void handlePlayNext();
      },
    },
    {
      key: 'toggle-queue',
      label: inQueue ? t('detail.removeFromQueue') : t('detail.addToQueue'),
      icon: inQueue ? 'queueMusic' : 'playlistAdd',
      testId: `preview-ep-queue-${idx}`,
      onSelect: () => {
        void handleToggleQueue();
      },
    },
  ];

  return (
    <>
      <div className="m-swipe-container">
        {swipeDirection === 'left' && (
          <div
            aria-hidden="true"
            className={cx(
              'm-swipe-hint',
              'm-swipe-hint--left',
              'm-swipe-hint--primary',
              swipeArmed && 'is-armed',
            )}
            data-testid={`swipe-hint-left-${epKey}`}
            data-swipe-armed={swipeArmed ? 'true' : 'false'}
          >
            <Icon name="playlistAdd" size={18} />
            <span>{t('detail.swipeHintPlayNext')}</span>
          </div>
        )}
        <div
          className={cx('m-episode-row', isCurrent && 'is-current', isPlaying && 'is-playing')}
          role="button"
          tabIndex={0}
          aria-haspopup="menu"
          aria-label={ep.title}
          data-testid={`preview-ep-row-${idx}`}
          style={
            swipeOffsetX !== 0
              ? { transform: `translateX(${swipeOffsetX}px)`, transition: 'none' }
              : undefined
          }
          {...handlers}
        >
          <div className="m-episode-row__thumb">
            <ArtworkImage
              src={ep.imageUrl}
              fallbackSrc={preview.parsed.imageUrl}
              allowProxyFallback={allowProxy}
              className="m-episode-row__thumb-img"
              loading="lazy"
              draggable={false}
              placeholder={
                <ArtworkPlaceholder
                  title={preview.parsed.title ?? preview.url}
                  iconSize={20}
                />
              }
            />
          </div>
          <div className="m-episode-row__body">
            <div className="m-episode-row__title">{ep.title}</div>
            {(dateStr || durStr) && (
              <div className="m-episode-row__meta">
                {dateStr && <span>{dateStr}</span>}
                {dateStr && durStr && <span>·</span>}
                {durStr && <span>{durStr}</span>}
              </div>
            )}
          </div>
        </div>
        {inlineUndo && (
          <div
            className="m-inline-undo m-inline-undo--overlay"
            role="status"
            aria-live="polite"
            data-testid={`inline-undo-${epKey}`}
          >
            <span className="m-inline-undo__text">{t('detail.addedPlayNext')}</span>
            <button
              type="button"
              className="m-inline-undo__btn"
              data-testid={`inline-undo-btn-${epKey}`}
              onClick={() => {
                void handleRunInlineUndo();
              }}
            >
              {t('common.undo')}
            </button>
          </div>
        )}
      </div>

      {ctxPos !== null && (
        <ContextMenu
          open
          x={ctxPos.x}
          y={ctxPos.y}
          onClose={() => setCtxPos(null)}
          items={buildMenuItems()}
          testId="preview-ep-context-menu"
        />
      )}
    </>
  );
});
