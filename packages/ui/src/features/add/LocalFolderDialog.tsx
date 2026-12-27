/**
 * Local Folder virtual feed dialog (`DESIGN.md` §4.2, `ARCHITECTURE.md` §4.2).
 */
import { useEffect, useRef, useState } from 'react';
import { useRouteStore } from '../../app/routes';
import { Button, Dialog } from '../../components/m3';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';
import { ERROR_SNACKBAR_DURATION_MS, extractErrorMessage } from '../../lib/errors';
import { showSnackbar } from '../../stores/snackbar';

export function LocalFolderDialog() {
  const host = useHost();
  const t = useT();

  const open = useRouteStore((s) => s.localFolderOpen);
  const setOpen = useRouteStore((s) => s.setLocalFolderOpen);
  const openPodcastDetail = useRouteStore((s) => s.openPodcastDetail);

  const [folderPath, setFolderPath] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [browserDirs, setBrowserDirs] = useState<readonly string[]>([]);
  const [parentDir, setParentDir] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const pickingRef = useRef(false);
  const browseSeqRef = useRef(0);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const busy = submitting || picking;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const browseTo = async (targetPath?: string) => {
    if (!host.files.listDirectory || submittingRef.current || pickingRef.current) return;
    const session = sessionRef.current;
    const seq = ++browseSeqRef.current;
    setErrorMsg(null);
    try {
      const res = await host.files.listDirectory(targetPath);
      if (!mountedRef.current || session !== sessionRef.current || seq !== browseSeqRef.current) {
        return;
      }
      setFolderPath(res.path);
      setParentDir(res.parent);
      setBrowserDirs(res.dirs);
      const base = res.path.split(/[\\/]/).filter(Boolean).pop() ?? res.path;
      setDisplayName((prev) => prev || base);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    sessionRef.current += 1;
    browseSeqRef.current += 1;
    if (!open) {
      setFolderPath('');
      setDisplayName('');
      setBrowserDirs([]);
      setParentDir(undefined);
      setErrorMsg(null);
      return;
    }
    setErrorMsg(null);
    if (!host.info.capabilities.folderPicker && host.files.listDirectory) {
      void browseTo();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, host]);

  const handleSystemPick = async () => {
    if (!host.files.pickFolder || submittingRef.current || pickingRef.current) return;
    const session = sessionRef.current;
    pickingRef.current = true;
    setPicking(true);
    setErrorMsg(null);
    try {
      const picked = await host.files.pickFolder();
      if (!mountedRef.current || session !== sessionRef.current) return;
      if (picked) {
        setFolderPath(picked.ref);
        setDisplayName(picked.displayName);
      }
    } catch (err) {
      const msg = extractErrorMessage(err, t('local.addFailed'));
      if (mountedRef.current && session === sessionRef.current) {
        setErrorMsg(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
      }
    } finally {
      pickingRef.current = false;
      if (mountedRef.current) setPicking(false);
    }
  };

  const handleSubmit = async () => {
    const ref = folderPath.trim();
    if (!ref || submittingRef.current || pickingRef.current) return;
    const inferredName =
      displayName.trim() || ref.split(/[\\/]/).filter(Boolean).pop() || ref;
    const session = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const feed = await host.feeds.addLocalFolder({ ref, displayName: inferredName });
      if (!mountedRef.current || session !== sessionRef.current) return;
      setOpen(false);
      openPodcastDetail(feed.feedKey);
    } catch (err) {
      const msg = extractErrorMessage(err, t('local.addFailed'));
      if (mountedRef.current && session === sessionRef.current) {
        setErrorMsg(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title={t('local.title')}
      testId="local-folder-dialog"
      actions={
        <>
          <Button variant="text" onClick={() => setOpen(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            disabled={!folderPath.trim() || busy}
            data-testid="local-folder-submit-btn"
            onClick={() => {
              void handleSubmit();
            }}
          >
            {t('local.add')}
          </Button>
        </>
      }
    >
      <p style={{ margin: 0, color: 'var(--md-sys-color-on-surface-variant)' }}>
        {t('local.hint')}
      </p>

      {errorMsg && (
        <div className="m-error-banner" role="alert" data-testid="local-folder-error">
          {errorMsg}
        </div>
      )}

      {host.info.capabilities.folderPicker && host.files.pickFolder && (
        <Button
          variant="tonal"
          icon="folder"
          disabled={busy}
          data-testid="local-folder-pick-btn"
          onClick={() => {
            void handleSystemPick();
          }}
        >
          {t('local.pickSystem')}
        </Button>
      )}

      <label className="m-field">
        <span className="m-field__label">{t('local.folderPath')}</span>
        <input
          className="m-field__input"
          type="text"
          data-testid="local-folder-path-input"
          value={folderPath}
          onChange={(e) => {
            setFolderPath(e.target.value);
            if (errorMsg) setErrorMsg(null);
          }}
        />
      </label>

      <label className="m-field">
        <span className="m-field__label">{t('local.displayName')}</span>
        <input
          className="m-field__input"
          type="text"
          data-testid="local-folder-name-input"
          value={displayName}
          onChange={(e) => {
            setDisplayName(e.target.value);
            if (errorMsg) setErrorMsg(null);
          }}
        />
      </label>

      {browserDirs.length > 0 && (
        <div
          style={{
            maxHeight: 160,
            overflowY: 'auto',
            border: '1px solid var(--md-sys-color-outline-variant)',
            borderRadius: 8,
            padding: 6,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {parentDir && (
            <button
              type="button"
              className="m-menu__item"
              disabled={busy}
              onClick={() => {
                void browseTo(parentDir);
              }}
            >
              ↑ {t('local.parentDir')} ({parentDir})
            </button>
          )}
          {browserDirs.map((dir) => (
            <button
              key={dir}
              type="button"
              className="m-menu__item"
              disabled={busy}
              onClick={() => {
                if (submittingRef.current || pickingRef.current) return;
                const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
                setDisplayName(name);
                void browseTo(dir);
              }}
            >
              {dir}
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}
