import * as crypto from 'node:crypto';
import * as vscode from 'vscode';

/** What a panel's page sends us. Nothing in it is trusted: ids and paths are looked up before use. */
export interface PanelMessage {
  do: string;
  id?: string;
  session?: string;
  server?: string;
  path?: string;
  name?: string;
  data?: Uint8Array;
}

/**
 * A panel drawn by our own page (media/panel.js) rather than by VS Code's list, which only has one
 * line per row. The page shows whatever `model` returns, and is told again only when that changes.
 */
export class Panel implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private last = '';
  private running = false;
  private again = false;
  /** Whether the page has started. Used in tests. */
  ready = false;

  constructor(
    private readonly kind: 'sessions' | 'files',
    private readonly media: vscode.Uri,
    readonly model: () => Promise<unknown>,
    private readonly onMessage: (message: PanelMessage) => Promise<void>,
    private readonly onReady: () => Promise<unknown> = async () => undefined
  ) {}

  get visible(): boolean {
    return this.view?.visible ?? false;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const { webview } = view;
    webview.options = { enableScripts: true, localResourceRoots: [this.media] };
    webview.onDidReceiveMessage((m: PanelMessage) => void this.receive(m));
    view.onDidChangeVisibility(() => this.refresh());
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
    const nonce = crypto.randomBytes(16).toString('hex');
    const file = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.media, name)).toString();
    webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${file('panel.css')}"></head>
<body data-kind="${this.kind}" data-vscode-context='{"preventDefaultContextMenuItems":true}'><main></main><script nonce="${nonce}" src="${file('panel.js')}"></script></body></html>`;
  }

  async receive(message: PanelMessage): Promise<void> {
    if (message.do === 'ready') {
      this.ready = true;
      this.last = ''; // a new page knows nothing yet
      await this.send({ type: 'setup', setup: await this.onReady() });
      return this.refresh();
    }
    await this.onMessage(message);
  }

  async send(message: unknown): Promise<void> {
    await this.view?.webview.postMessage(message);
  }

  /** Draws again if something shown has changed. Calls that come while it's at it count as one more. */
  refresh(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    if (!this.visible || !this.ready) {
      return;
    }
    this.running = true;
    void this.model()
      .then(async (model) => {
        const now = JSON.stringify(model);
        if (now !== this.last) {
          this.last = now;
          await this.send({ type: 'model', model });
        }
      })
      .catch(() => undefined) // tmux went away for a moment: the next pass gets it
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.refresh();
        }
      });
  }
}
