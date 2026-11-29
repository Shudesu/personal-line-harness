import { mountWizard } from './wizard.js';
// A key in the URL fragment (#key=...) is never sent to the server; read it once and remove it from the address bar.
let initialKey = '';
const hash = new URLSearchParams(location.hash.slice(1));
if (hash.has('key')) { initialKey = hash.get('key'); history.replaceState(null, '', location.pathname + location.search); }
mountWizard(document.getElementById('app'), { initialKey });
