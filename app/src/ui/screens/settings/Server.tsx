// Server updates (the owner of a self-hosted server only; core/api/serverUpdate.ts): the version the server runs,
// GitHub's latest release with its notes, Check now, and the commands that update it. The server backs up its database
// before a new version changes it, so the commands are safe to run.
import { useEffect } from 'react';
import { RefreshCw, ServerCog, ShieldCheck, Terminal } from 'lucide-react';
import { isServerOwner, UPDATE_COMMANDS, type ServerUpdate } from '@/core/api/serverUpdate';
import { isDesktop, isNative, openExternal } from '@/core/native';
import { checkServerUpdateNow, loadServerUpdate, useServerUpdate, useServerUpdateInfo } from '@/state/serverUpdate';
import { useSession } from '@/state/session';
import { Button, SkeletonText, toast } from '../../components';
import { ReleaseNotes } from '../../update/ReleaseNotes';
import { Actions, CopyButton, Hint, SectionCard, timeAgo } from './account/parts';
import '../../update/ServerUpdate.css';

/** the update steps in the repository the server checks (it says which) */
const docsUrl = (repo: string) => `https://github.com/${repo}/blob/main/docs/SELF-HOSTING.md#11-backups-updates-and-moving`;

function openOut(e: { preventDefault: () => void }, url: string) {
  if (!isNative && !isDesktop) return;
  e.preventDefault();
  void openExternal(url);
}

function Command({ label, text }: { label: string; text: string }) {
  return (
    <div className="aw-srvupd-cmd">
      <span className="aw-srvupd-cmd__label">{label}</span>
      <div className="aw-srvupd-cmd__row">
        <code>{text}</code>
        <CopyButton text={text} />
      </div>
    </div>
  );
}

/** The card as it shows `info` (no answer yet: loading or Try again). */
export function UpdateCardView({ info, loading, checking, onCheck, onRetry }: {
  info: ServerUpdate | undefined;
  loading: boolean;
  checking: boolean;
  onCheck: () => void;
  onRetry: () => void;
}) {
  if (!info) {
    return (
      <SectionCard icon={ServerCog} title="Server updates" status={loading ? 'Asking your server' : 'Your server did not answer'}>
        {loading ? <SkeletonText lines={2} /> : (
          <Actions>
            <Button icon={RefreshCw} onClick={onRetry}>Try again</Button>
          </Actions>
        )}
      </SectionCard>
    );
  }
  const { latest, available } = info;
  const status = !info.enabled
    ? `Host-Caster ${info.current} · update checks are off`
    : available && latest
      ? `Host-Caster ${latest.version} is available`
      : `Host-Caster ${info.current} · ${info.checkedAt ? `checked ${timeAgo(info.checkedAt)}` : 'not checked yet'}`;
  return (
    <SectionCard
      icon={ServerCog}
      tone={available ? 'signal' : 'neutral'}
      title="Server updates"
      status={status}
      badge={available ? { label: 'Update', tone: 'warm', dot: true } : info.enabled && info.checkedAt ? { label: 'Up to date', tone: 'ok' } : undefined}
    >
      <div className="aw-srvupd" data-server-update>
        {available && latest ? (
          <>
            <p className="aw-srvupd__headline">
              Host-Caster {latest.version} is available (this server runs {info.current}).
            </p>
            <p className="aw-srvupd__meta">
              {latest.name}
              {latest.publishedAt ? ` · ${new Date(latest.publishedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}
              {' · '}
              <a href={latest.url} target="_blank" rel="noopener noreferrer" onClick={(e) => openOut(e, latest.url)}>
                Release page
              </a>
            </p>
            {latest.notes ? <ReleaseNotes notes={latest.notes} /> : null}
          </>
        ) : (
          <p className="aw-acct-desc">
            This server runs Host-Caster {info.current}
            {info.enabled && latest ? ', the newest version.' : '.'}
            {info.enabled ? ' It asks GitHub once a day whether a newer one is out and tells you here and on Home.' : ''}
          </p>
        )}
        {!info.enabled && (
          <Hint>Update checks are off on this server (UPDATE_CHECK=off). Updating works the same way; see the release page on GitHub.</Hint>
        )}
        {info.enabled && info.error && <Hint>Last try: {info.error}.</Hint>}
        {info.enabled && (
          <Actions>
            <Button icon={RefreshCw} loading={checking} onClick={onCheck}>
              Check now
            </Button>
          </Actions>
        )}
      </div>
    </SectionCard>
  );
}

/** The commands (docs/SELF-HOSTING.md, section 11) with copy buttons, and the backup line. */
export function HowToCard({ repo }: { repo?: string }) {
  return (
    <SectionCard icon={Terminal} title="How to update" status="On the computer that runs the server, in the folder you set it up from">
      <div className="aw-srvupd">
        <Command label="With Docker" text={UPDATE_COMMANDS.docker} />
        <Command label="Without Docker" text={UPDATE_COMMANDS.node} />
        <Command label="Then restart it (systemd)" text={UPDATE_COMMANDS.restart} />
        <Hint icon={ShieldCheck}>
          Your data stays; the server backs up its database automatically before an update changes it.
        </Hint>
        {repo && (
          <p className="aw-srvupd__meta">
            <a href={docsUrl(repo)} target="_blank" rel="noopener noreferrer" onClick={(e) => openOut(e, docsUrl(repo))}>
              All the steps, and how to go back
            </a>
          </p>
        )}
      </div>
    </SectionCard>
  );
}

/** Settings, Server updates: listed only for the owner of a self-hosted server. */
export default function Server() {
  const owner = useSession((s) => s.config?.edition !== 'online' && Boolean(s.session?.user.serverOwner));
  const info = useServerUpdateInfo();
  const loading = useServerUpdate((s) => s.loading);
  const checking = useServerUpdate((s) => s.checking);
  const checkNow = async () => {
    const problem = await checkServerUpdateNow();
    const now = useServerUpdate.getState().info;
    if (problem) toast.error('Could not check', problem);
    else if (now && !now.available) toast.success('Up to date', `This server runs the newest Host-Caster (${now.current}).`);
  };
  useEffect(() => {
    if (owner) void loadServerUpdate(true);
  }, [owner]);
  if (!owner || !isServerOwner()) {
    return (
      <SectionCard icon={ServerCog} title="Server updates" status="For the person who runs this server">
        <p className="aw-acct-desc">The owner of a Host-Caster server you run yourself sees its updates here.</p>
      </SectionCard>
    );
  }
  return (
    <div className="aw-acct-stack">
      <UpdateCardView info={info} loading={loading} checking={checking} onCheck={() => void checkNow()} onRetry={() => void loadServerUpdate(true)} />
      <HowToCard repo={info?.repo} />
    </div>
  );
}
