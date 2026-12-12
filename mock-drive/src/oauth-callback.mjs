const query = new URLSearchParams(location.search);
const fragment = new URLSearchParams(location.hash.slice(1));
const granted = !query.has('error') && !fragment.has('error') &&
  (query.get('code') || fragment.get('access_token'));
const result = document.getElementById(granted ? 'completed' : 'denied');
if (!(result instanceof HTMLTemplateElement)) throw new Error('Missing OAuth result template');
document.body.replaceChildren(result.content);
