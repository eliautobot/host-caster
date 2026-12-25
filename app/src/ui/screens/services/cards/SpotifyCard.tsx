import { useEffect, useState } from 'react';
import { Copy, Library, LogIn, RefreshCw, Unplug } from 'lucide-react';
import { api } from '@/core/api';
import { isNative } from '@/core/native';
import {
  beginSpotifyLogin,
  missingSpotifyScopes,
  disconnectSpotify,
  getSpotifyPrefs,
  listSpotifyDevices,
  setSpotifyClientId,
  setSpotifyPrefs,
  spotifyProfile,
  spotifyRedirectProblem,
  spotifyRedirectUri,
  webPlaybackSupported,
  type SpotifyDevice,
  type SpotifyPlayMode,
} from '@/core/services/spotify';
import { navigate } from '@/state/router';
import { useSettings } from '@/state/settings';
import { Button, IconButton, Select, TextField, toast } from '../../../components';
import { runAction } from '../../../actions';
import { BusyButton, errorText, useAsync } from '../parts';
import { useSpotifyAccount } from '../useSpotifyAccount';
import { CardText, Caps, Note, ServiceCard } from './CardFrame';

const DASHBOARD = 'https://developer.spotify.com/dashboard';

function CopyBox({ value }: { value: string }) {
  return (
    <div className="aw-svc-copy">
      <code title={value}>{value}</code>
      <IconButton
        icon={Copy}
        size="sm"
        label="Copy"
        onClick={() =>
          void runAction(async () => {
            await navigator.clipboard.writeText(value);
            toast.success('Copied');
          })
        }
      />
    </div>
  );
}

function PlaybackPrefs() {
  const prefs = useAsync(getSpotifyPrefs, []);
  const [devices, setDevices] = useState<SpotifyDevice[]>();
  const [devErr, setDevErr] = useState<string>();
  const mode = prefs.data?.mode ?? 'auto';
  const browserOk = webPlaybackSupported();

  const loadDevices = async () => {
    setDevErr(undefined);
    try {
      setDevices(await listSpotifyDevices());
    } catch (err) {
      setDevErr(errorText(err));
    }
  };
  useEffect(() => {
    if (mode === 'connect' || !browserOk) void loadDevices();
  }, [mode, browserOk]);

  const options: { value: SpotifyPlayMode; label: string; disabled?: boolean }[] = [
    { value: 'auto', label: browserOk ? 'Automatic (this browser, else my Spotify app)' : 'Automatic (my Spotify app)' },
    { value: 'browser', label: browserOk ? 'This browser' : 'This browser (not supported here)', disabled: !browserOk },
    { value: 'connect', label: 'My Spotify app or speaker (Spotify Connect)' },
  ];
  return (
    <div className="aw-svc-form">
      <Select
        label="Play Spotify on"
        value={mode}
        options={options}
        onChange={(m) => void setSpotifyPrefs({ mode: m }).then(prefs.reload)}
      />
      {(mode === 'connect' || !browserOk) && (
        <div className="aw-svc-form__row">
          <div className="aw-svc-toolbar__row">
            <Select
              label="Device"
              className="aw-grow"
              value={prefs.data?.deviceId ?? ''}
              options={[
                { value: '', label: 'Whichever is active' },
                ...(devices ?? []).map((d) => ({ value: d.id!, label: `${d.name} (${d.type}${d.is_active ? ', active' : ''})` })),
              ]}
              onChange={(id) =>
                void setSpotifyPrefs({ deviceId: id || undefined, deviceName: devices?.find((d) => d.id === id)?.name }).then(prefs.reload)
              }
            />
            <IconButton icon={RefreshCw} label="Refresh devices" variant="solid" onClick={() => void loadDevices()} />
          </div>
          {(devErr || (devices && !devices.length)) && (
            <p className="aw-field__hint">{devErr ?? 'No device is online. Open Spotify on your phone or computer.'}</p>
          )}
        </div>
      )}
    </div>
  );
}

export function SpotifyCard() {
  const sp = useSettings((s) => s.settings.connections.spotify);
  const serverId = (api.config as { spotifyClientId?: string } | undefined)?.spotifyClientId;
  const [clientId, setClientId] = useState(sp?.clientId ?? '');
  const [idError, setIdError] = useState<string>();
  useEffect(() => setClientId(sp?.clientId ?? ''), [sp?.clientId]);
  const account = useSpotifyAccount(); // this device's own sign-in; `sp` is shared by all devices (the Client ID)
  const connected = Boolean(account?.connected);
  const redirect = spotifyRedirectUri();
  const redirectProblem = spotifyRedirectProblem();
  const haveId = Boolean(sp?.clientId || serverId);

  useEffect(() => {
    if (connected && !account?.displayName) void spotifyProfile().catch(() => undefined);
  }, [connected, account?.displayName]);

  // connected before Host-Caster asked for a permission it needs now (user-read-email for the browser player)
  const missing = missingSpotifyScopes(account?.scope);

  const saveId = async () => {
    setIdError(undefined);
    try {
      await setSpotifyClientId(clientId);
      return true;
    } catch (err) {
      setIdError(errorText(err));
      return false;
    }
  };

  return (
    <ServiceCard
      kind="spotify"
      id="svc-spotify"
      title="Spotify"
      status={!account ? undefined : connected ? 'connected' : haveId ? 'off' : 'attention'}
      statusLine={
        connected
          ? `Connected${account?.displayName ? ` as ${account.displayName}` : ''}`
          : account && sp?.clientId
            ? 'Not connected on this device'
            : 'Uses your own free Spotify developer app'
      }
    >
      <CardText>
        Import your playlists and Liked Songs. In a desktop browser Host-Caster plays Spotify itself; on phones it remote-controls
        your Spotify app and the hosts talk between songs.
      </CardText>
      <Caps items={[['Your playlists + Liked Songs'], ['Search'], ['Plays with Premium'], ['Free accounts', false]]} />
      <Note>
        <b>Spotify Premium is required</b> to play from Host-Caster (Spotify&apos;s rule for all apps). New Spotify developer apps
        also need a Premium owner and allow up to 5 listeners you add by email.
      </Note>

      {!account ? null : connected ? (
        <>
          {missing.length > 0 && (
            <Note>
              <b>Reconnect Spotify to play here.</b> Host-Caster now asks Spotify for one more permission that its player needs (your
              email, which Spotify&apos;s player checks; Host-Caster never stores it). Your playlists stay.
              <div className="aw-svc-actions">
                <Button variant="primary" icon={LogIn} onClick={() => void runAction(() => beginSpotifyLogin({ showDialog: true }))}>
                  Reconnect Spotify
                </Button>
              </div>
            </Note>
          )}
          <PlaybackPrefs />
          <div className="aw-svc-actions">
            <Button variant="primary" icon={Library} onClick={() => navigate('/services/spotify')}>
              Browse Spotify
            </Button>
            <BusyButton variant="ghost" icon={Unplug} onRun={() => disconnectSpotify()} success="Spotify disconnected">
              Disconnect
            </BusyButton>
          </div>
        </>
      ) : (
        <div className="aw-svc-form">
          {sp?.clientId && (
            <Note>
              <b>Each device signs in to Spotify by itself.</b> Your Client ID is already here from your account: press Connect Spotify to
              play on this device too.{isNative && !serverId ? ' Your Spotify app needs the Redirect URI below first.' : ''}
            </Note>
          )}
          {!serverId && (
            <>
              <ol className="aw-svc-steps">
                <li>
                  Open the{' '}
                  <a href={DASHBOARD} target="_blank" rel="noreferrer">
                    Spotify developer dashboard
                  </a>{' '}
                  and create an app (choose Web API and Web Playback SDK).
                </li>
                <li>Add this Redirect URI{isNative ? '' : ' (and hostcaster://spotify for the phone app)'}:</li>
              </ol>
              <CopyBox value={redirect} />
              <ol className="aw-svc-steps" start={3}>
                <li>Under User management, add the email of each Spotify account that will listen.</li>
                <li>Paste the app&apos;s Client ID here.</li>
              </ol>
              <TextField
                label="Client ID"
                value={clientId}
                onChange={setClientId}
                onBlur={() => clientId !== (sp?.clientId ?? '') && void saveId()}
                placeholder="32 characters, from your Spotify app"
                spellCheck={false}
                autoComplete="off"
                error={idError}
              />
            </>
          )}
          {redirectProblem && <Note>{redirectProblem}</Note>}
          <div className="aw-svc-actions">
            <Button
              variant="primary"
              icon={LogIn}
              disabled={Boolean(redirectProblem) || (!clientId.trim() && !serverId)}
              onClick={() =>
                void runAction(async () => {
                  if (!serverId && !(await saveId())) return;
                  await beginSpotifyLogin();
                })
              }
            >
              Connect Spotify
            </Button>
          </div>
        </div>
      )}
    </ServiceCard>
  );
}
