// Finds commands that download something and run it, and links to programs, in text that a stranger wrote.
// Attackers answer real issues with a "fix" of this kind, and it installs a password stealer. Used on
// issues and comments (scripts/ci-comment-guard.mjs) and on what a pull request adds (scripts/check-pr.mjs).
//
// This is a filter for the common forms, not proof that a text is safe: whoever knows it can write around it.

const DOWNLOAD = String.raw`(?:curl(?:\.exe)?|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|bitsadmin|certutil|DownloadString|DownloadFile|DownloadData)`;
const SHELL = String.raw`(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+(?:\S+=\S*\s+)*)?(?:/\S*/)?(?:ba|z|da|k|fi)?sh\b|(?:sudo\s+(?:-\S+\s+)*)?(?:/\S*/)?(?:python[\d.]*|node|perl|ruby|osascript)\b(?=\s*(?:-\s|-$|$|[)'"\x60|;&]))`;
const PROGRAM = String.raw`(?:exe|msi|msix|scr|com|bat|cmd|ps1|psm1|vbs|vbe|jse|wsf|hta|lnk|jar|apk|dmg|pkg|appimage|deb|rpm|dll|node|zip|rar|7z|iso|img|cab)`;

const RULES = [
  ['downloads a script and runs it', new RegExp(String.raw`\b${DOWNLOAD}\b[^\n]*\|\s*(?:${SHELL}|iex\b|Invoke-Expression\b|powershell\b|pwsh\b|cmd\b)`, 'i')],
  ['downloads a script and runs it', new RegExp(String.raw`(?:\biex\b|\bInvoke-Expression\b)[^\n]*\b(?:${DOWNLOAD}|Net\.WebClient|https?:)`, 'i')],
  ['downloads a script and runs it', new RegExp(String.raw`\b(?:ba|z|da)?sh\s+(?:-\w+\s+)?["']?(?:<\(|\$\(|\x60)\s*${DOWNLOAD}\b`, 'i')],
  ['downloads a file and starts it', new RegExp(String.raw`\b${DOWNLOAD}\b[^\n]*(?:;|&&?|\n)\s*(?:Start-Process|saps|start|chmod\s+\+?\w+|&\s*["'$.]|\./|\.\\|msiexec|rundll32|regsvr32)`, 'i')],
  ['runs hidden or encoded PowerShell', /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:e|en|enc\w*|ec|w(?:indowstyle)?\s+(?:h(?:idden)?|1))\b/i],
  ['decodes text and runs it', /\bbase64\s+(?:-d|-D|--decode)\b[^\n]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da)?sh\b|\bFromBase64String\b[^\n]*(?:\biex\b|Invoke-Expression|\bLoad\()|(?:\biex\b|Invoke-Expression)[^\n]*\bFromBase64String\b/i],
  ['runs code from the web with a Windows tool', /\b(?:mshta|rundll32|regsvr32|msiexec|wscript|cscript|installutil)(?:\.exe)?\b[^\n]*https?:/i],
  ['turns protection off', /\b(?:Add|Set)-MpPreference\b|DisableRealtimeMonitoring|\bspctl\s+--master-disable\b|\bxattr\s+-\w*[cd]\w*\b[^\n]*(?:quarantine|\.app)/i]
];
// Files of this repository and of the projects that seek2mp4 itself points to.
const KNOWN_HOSTS = /^https:\/\/(?:github\.com\/TongDucThanhNam\/seek2mp4\/|registry\.npmjs\.org\/|nodejs\.org\/|github\.com\/electron\/electron\/releases\/download\/)/i;
// What `seek2mp4 setup` up to 0.2.13 prints on Linux. People paste that report, as the form asks.
const OWN_OUTPUT = /curl -fsSL https:\/\/deb\.nodesource\.com\/setup_22\.x \| sudo -E bash - && sudo apt-get install -y nodejs/g;

/** What is unsafe in `text`: [{ what, text }], empty when nothing was found. */
export function findUnsafe(text) {
  // Commands continue over lines with ` (PowerShell), \ (shell) and ^ (cmd), and zero-width characters hide them.
  const clean = String(text || '').normalize('NFKC').replace(/[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g, '')
    .replace(/\r\n?/g, '\n').replace(/[`\\^][ \t]*\n[ \t>]*/g, ' ').replace(OWN_OUTPUT, '');
  // `i``e``x` and i^e^x are iex to the shells that read them.
  const forms = [clean, clean.replace(/(?<=\w)[`^](?=\w)/g, ''), clean.replace(/(["'])\s*\+\s*\1/g, '')];
  const found = [];
  for (const [what, re] of RULES) {
    const m = forms.map((f) => re.exec(f)).find(Boolean);
    if (m && !found.some((f) => f.what === what)) found.push({ what, text: m[0].slice(0, 200) });
  }
  for (const m of clean.matchAll(new RegExp(String.raw`https?://[^\s<>"')\]\x60]+?\.${PROGRAM}(?=$|[\s<>"')\]\x60?#.,;])`, 'gi'))) {
    if (KNOWN_HOSTS.test(m[0]) || /\/archive\/refs\//.test(m[0])) continue;
    found.push({ what: 'links to a program or an archive', text: m[0].slice(0, 200) });
    break;
  }
  return found;
}
