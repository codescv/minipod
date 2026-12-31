/**
 * Full-height Expanded Player sheet on mobile (`DESIGN.md` §4.6).
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useRouteStore } from '../../app/routes';
import {
  ArtworkImage,
  ArtworkPlaceholder,
  BottomSheet,
  Button,
  Icon,
  IconButton,
  shouldUseImageProxy,
} from '../../components/m3';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';
import { formatClock, formatRemainingClock, formatSpeed } from '../../lib/format';
import { usePlayer } from '../../player/usePlayer';
import { ChaptersList, ShownotesView } from './ChaptersPanel';

export function ExpandedPlayer() {
  const open = useRouteStore((s) => s.expandedPlayerOpen);
  const [chaptersOpen, setChaptersOpen] = useState(true);
  const [notesOpen, setNotesOpen] = useState(false);

  // Never subscribe to high-frequency `usePlayer()` position ticks while the sheet is closed.
  if (!open) return null;

  return (
    <ExpandedPlayerContent
      chaptersOpen={chaptersOpen}
      setChaptersOpen={setChaptersOpen}
      notesOpen={notesOpen}
      setNotesOpen={setNotesOpen}
    />
  );
}

function ExpandedPlayerContent({
  chaptersOpen,
  setChaptersOpen,
  notesOpen,
  setNotesOpen,
}: {
  readonly chaptersOpen: boolean;
  readonly setChaptersOpen: Dispatch<SetStateAction<boolean>>;
  readonly notesOpen: boolean;
  readonly setNotesOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const host = useHost();
  const t = useT();
  const player = usePlayer();

  const setOpen = useRouteStore((s) => s.setExpandedPlayerOpen);
  const setSleepTimerSheetOpen = useRouteStore((s) => s.setSleepTimerSheetOpen);

  const [scrubPositionMs, setScrubPositionMs] = useState<number | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const isScrubbingRef = useRef(false);
  const scrubValueRef = useRef<number | null>(null);

  const episode = player.episode;
  const episodeKey = episode?.episodeKey;
  const durationMs = player.snapshot.durationMs ?? episode?.durationMs ?? 0;
  const positionMs = player.snapshot.positionMs;
  const displayPositionMs = scrubPositionMs ?? positionMs;
  const sliderMax = Math.max(durationMs > 0 ? durationMs : 3_600_000, displayPositionMs, 1000);
  const isVideoInline = episode?.mediaType === 'VIDEO' && player.engine.capabilities.video;
  const isAudioOnlyVideo = episode?.mediaType === 'VIDEO' && !player.engine.capabilities.video;
  const sleepActive = player.sleepTimer.timer.mode !== 'off';

  useEffect(() => {
    isScrubbingRef.current = false;
    scrubValueRef.current = null;
    setIsScrubbing(false);
    setScrubPositionMs(null);
  }, [episodeKey]);

  const startScrub = useCallback((e: { stopPropagation(): void }) => {
    e.stopPropagation();
    isScrubbingRef.current = true;
    setIsScrubbing(true);
  }, []);

  const commitScrub = useCallback(() => {
    if (!isScrubbingRef.current) return;
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    const committed = scrubValueRef.current;
    scrubValueRef.current = null;
    setScrubPositionMs(null);
    if (committed !== null) {
      player.seekTo(committed);
    }
  }, [player]);

  useEffect(() => {
    if (!isScrubbing && scrubPositionMs === null) return;
    const handleWindowRelease = () => {
      commitScrub();
    };
    window.addEventListener('pointerup', handleWindowRelease);
    window.addEventListener('pointercancel', handleWindowRelease);
    window.addEventListener('touchend', handleWindowRelease);
    window.addEventListener('touchcancel', handleWindowRelease);
    window.addEventListener('mouseup', handleWindowRelease);
    return () => {
      window.removeEventListener('pointerup', handleWindowRelease);
      window.removeEventListener('pointercancel', handleWindowRelease);
      window.removeEventListener('touchend', handleWindowRelease);
      window.removeEventListener('touchcancel', handleWindowRelease);
      window.removeEventListener('mouseup', handleWindowRelease);
    };
  }, [isScrubbing, scrubPositionMs, commitScrub]);

  return (
    <BottomSheet
      open={Boolean(episode)}
      onClose={() => setOpen(false)}
      title={episode?.title ?? t('app.name')}
      fullHeight
      registerBack={false} // `useRouteStore.goBack()` already unwinds `expandedPlayerOpen` in LIFO order
      testId="expanded-player"
    >
      {episode && (
        <div className="m-expanded-player">
          <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <IconButton
              icon="expandMore"
              label={t('player.collapse')}
              data-testid="expanded-collapse-btn"
              onClick={() => setOpen(false)}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Button
                variant={sleepActive ? 'tonal' : 'text'}
                icon="sleep"
                aria-label={t('player.sleepTimer')}
                data-testid="expanded-sleep-btn"
                onClick={() => setSleepTimerSheetOpen(true)}
              >
                {sleepActive && player.sleepTimer.remainingMs !== undefined
                  ? formatClock(player.sleepTimer.remainingMs)
                  : ''}
              </Button>
              <Button
                variant="tonal"
                aria-label={t('player.speed')}
                data-testid="expanded-speed-btn"
                onClick={player.cycleSpeed}
              >
                {formatSpeed(player.snapshot.speed)}
              </Button>
            </div>
          </header>

          {isVideoInline ? (
            <div
              className="m-video-surface"
              ref={player.attachVideoSurface}
              data-testid="expanded-video-surface"
            />
          ) : (
            <div className="m-expanded-player__artwork-wrap">
              <ArtworkImage
                src={player.artworkUrl}
                extraFallbackSrc={player.episodeArtworkUrl}
                fallbackSrc={player.fallbackArtworkUrl}
                allowProxyFallback={shouldUseImageProxy(host.info.platform)}
                className="m-expanded-player__artwork"
                testId="expanded-artwork-img"
                placeholder={
                  <ArtworkPlaceholder title={player.feedTitle} size="xl" iconSize={72} />
                }
              />
            </div>
          )}

          {isAudioOnlyVideo && (
            <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 10 }}>
              <span className="m-pill-badge">{t('detail.audioOnly')}</span>
              {episode.enclosureUrl && (
                <Button
                  variant="outlined"
                  icon="openExternal"
                  onClick={() => {
                    if (episode.enclosureUrl) void host.files.openExternal(episode.enclosureUrl);
                  }}
                >
                  {t('detail.openInVideoPlayer')}
                </Button>
              )}
            </div>
          )}

          <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ font: 'var(--md-sys-typescale-title-medium)' }}>{episode.title}</div>
            {player.feedTitle && (
              <div style={{ font: 'var(--md-sys-typescale-body-medium)', color: 'var(--md-sys-color-on-surface-variant)' }}>
                {player.feedTitle}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div className="m-seek-wrap">
              <input
                className="m-seek-slider"
                type="range"
                min={0}
                max={sliderMax}
                step={1000}
                aria-label={t('player.seek')}
                data-testid="expanded-seek-slider"
                value={displayPositionMs}
                onPointerDown={startScrub}
                onTouchStart={startScrub}
                onMouseDown={startScrub}
                onPointerUp={commitScrub}
                onPointerCancel={commitScrub}
                onTouchEnd={commitScrub}
                onTouchCancel={commitScrub}
                onMouseUp={commitScrub}
                onBlur={commitScrub}
                onChange={(e) => {
                  const nextMs = Number.parseInt(e.target.value, 10);
                  if (!Number.isFinite(nextMs)) return;
                  if (isScrubbingRef.current) {
                    scrubValueRef.current = nextMs;
                    setScrubPositionMs(nextMs);
                  } else {
                    player.seekTo(nextMs);
                  }
                }}
              />
              {durationMs > 0 && player.chapters.length > 0 && (
                <div className="m-seek-ticks">
                  {player.chapters.map((ch, idx) => {
                    const leftPct = Math.min(100, Math.max(0, (ch.startMs / durationMs) * 100));
                    return (
                      <span
                        key={`${ch.startMs}-${idx}`}
                        className="m-seek-tick"
                        style={{ left: `${leftPct}%` }}
                      />
                    );
                  })}
                </div>
              )}
            </div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                font: 'var(--md-sys-typescale-label-small)',
                color: 'var(--md-sys-color-on-surface-variant)',
              }}
            >
              <span>{formatClock(displayPositionMs)}</span>
              <span>{formatRemainingClock(displayPositionMs, durationMs || undefined)}</span>
            </div>
          </div>

          <div className="m-transport-row">
            <IconButton
              icon="replay10"
              label={t('player.skipBack')}
              iconSize={28}
              data-testid="expanded-skip-back-btn"
              onClick={player.skipBack}
            />
            <IconButton
              icon={player.snapshot.playing ? 'pause' : 'play'}
              variant="filled"
              large
              label={player.snapshot.playing ? t('detail.pause') : t('detail.play')}
              data-testid="expanded-play-pause-btn"
              onClick={() => {
                void player.togglePlayPause();
              }}
            />
            <IconButton
              icon="forward30"
              label={t('player.skipForward')}
              iconSize={28}
              data-testid="expanded-skip-forward-btn"
              onClick={player.skipForward}
            />
          </div>

          {player.chapters.length > 0 && (
            <section style={{ borderTop: '1px solid var(--md-sys-color-outline-variant)', paddingTop: 8 }}>
              <button
                type="button"
                className="m-settings-row m-settings-row--clickable"
                data-testid="expanded-chapters-toggle"
                onClick={() => setChaptersOpen((v) => !v)}
              >
                <span style={{ font: 'var(--md-sys-typescale-title-small)' }}>
                  {t('player.chaptersCount', { count: player.chapters.length })}
                </span>
                <Icon name={chaptersOpen ? 'expandLess' : 'expandMore'} size={20} />
              </button>
              {chaptersOpen && <ChaptersList />}
            </section>
          )}

          <section style={{ borderTop: '1px solid var(--md-sys-color-outline-variant)', paddingTop: 8 }}>
            <button
              type="button"
              className="m-settings-row m-settings-row--clickable"
              data-testid="expanded-shownotes-toggle"
              onClick={() => setNotesOpen((v) => !v)}
            >
              <span style={{ font: 'var(--md-sys-typescale-title-small)' }}>
                {t('player.shownotes')}
              </span>
              <Icon name={notesOpen ? 'expandLess' : 'expandMore'} size={20} />
            </button>
            {notesOpen && <ShownotesView />}
          </section>
        </div>
      )}
    </BottomSheet>
  );
}
