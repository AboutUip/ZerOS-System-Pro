import { diagnostic } from './d2-service-semantics.test.mjs';

await diagnostic('vmcycle', ['Mm/vm', 'Mm/pages', 'Arch/trap']);
await diagnostic('boundarycheck', null, ['Test/probe']);
await diagnostic('openatcheck', null, ['Test/probe']);
await diagnostic('renamecheck');
