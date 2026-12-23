// Layer boundaries (refactoring phase 0-5). Only violations absent from .dependency-cruiser-known-violations.json fail the check.
// Update the baseline manually with the following command.
//   node node_modules/dependency-cruiser/bin/dependency-cruiser.mjs src --config .dependency-cruiser.cjs --output-type baseline > .dependency-cruiser-known-violations.json
const MAIN_SIDE = '^src/(backend|desktop|server|host|terminal)/';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'renderer-no-main-side',
      severity: 'error',
      comment: 'Keep renderer code separate from backend, desktop, server, host and terminal. Move shared contracts to shared. Imports from remote remain allowed for now because it contains shared modules. Revisit this later.',
      from: { path: '^src/renderer/' },
      to: { path: MAIN_SIDE },
    },
    {
      name: 'web-no-main-side',
      severity: 'error',
      comment: 'Web code must not import backend, desktop, server, host or terminal. It may import renderer to reuse UI code.',
      from: { path: '^src/web/' },
      to: { path: MAIN_SIDE },
    },
    {
      name: 'ui-no-node-electron',
      severity: 'error',
      comment: 'Renderer and web code must not use Node built-ins or Electron directly. Only existing violations are exempt.',
      from: { path: '^src/(renderer|web)/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'ui-no-electron',
      severity: 'error',
      comment: 'Renderer and web code must use the preload bridge instead of importing Electron directly. Existing violations are baselined.',
      from: { path: '^src/(renderer|web)/' },
      to: { path: '(^|/)node_modules/electron/', dependencyTypes: ['npm', 'npm-dev'] },
    },
    {
      name: 'ui-no-node-side-modules',
      severity: 'error',
      comment: 'The documents, speech, capture and screen modules use Node file APIs, preload scripts or speech processing. Move types and data needed by the renderer to shared.',
      from: { path: '^src/(renderer|web)/' },
      to: { path: '^src/(documents|speech|capture|screen)/' },
    },
    {
      name: 'backend-no-ui',
      severity: 'error',
      comment: 'Backend code must not import renderer, web, desktop shell, server or remote code. Dependencies must point inward to the backend.',
      from: { path: '^src/backend/' },
      to: { path: '^src/(renderer|web|desktop|server|remote)/' },
    },
    {
      name: 'shared-stays-inside',
      severity: 'error',
      comment: 'The shared layer must not import anything outside itself. Move required types into shared.',
      from: { path: '^src/shared/' },
      to: { path: '^src/', pathNot: '^src/shared/' },
    },
    {
      name: 'logic-stays-pure',
      severity: 'error',
      comment: 'Keep pure functions used by backend, renderer, desktop and remote in logic. Import only shared and logic. Do not use Node built-ins, npm packages or Electron. The shared-stays-inside rule blocks imports from logic into shared.',
      from: { path: '^src/logic/' },
      to: { pathNot: '^src/(shared|logic)/' },
    },
    {
      name: 'desktop-no-renderer',
      severity: 'error',
      comment: 'Desktop main-process code must not import renderer code across the process boundary. Move common code to shared.',
      from: { path: '^src/desktop/' },
      to: { path: '^src/renderer/' },
    },
    {
      name: 'server-no-desktop',
      severity: 'error',
      comment: 'Keep the server usable without the Electron shell. Do not import desktop code. Move common code to shared or server.',
      from: { path: '^src/server/' },
      to: { path: '^src/desktop/' },
    },
    {
      name: 'host-stays-shared',
      severity: 'error',
      comment: 'Desktop and server share the host request gateway, app action bridge and remote channel factory. Inject dependencies to avoid pulling in desktop, server, renderer, web or Electron.',
      from: { path: '^src/host/' },
      to: { path: '^src/(desktop|server|renderer|web)/|(^|/)node_modules/electron/' },
    },
    {
      name: 'cli-only-shared-and-node',
      severity: 'error',
      comment: 'The lair CLI is a single bundle that runs the app executable in Node mode. Use only Node built-ins and shared contracts and dictionaries. Do not import Electron, npm packages or app code such as backend or desktop. Keep the sole app contract in shared/cli-door.ts.',
      from: { path: '^src/cli/' },
      to: { pathNot: '^src/(shared|cli)/', dependencyTypesNot: ['core'] },
    },
    {
      name: 'no-circular',
      severity: 'error',
      // The baseline identifies cycles by file set. Splitting a file verbatim can report the same cycle under new names.
      // Changed path lengths can also make the checker choose another route and report old cycles that bypass the split files.
      // Before adding only those reported cycles, merge the split nodes and verify that the graph matches the original.
      // Phase 6c split src/renderer/panels.ts into five files under src/renderer/panels/. All 4,175 edges matched after merging. Of 157 added cycles, 149 crossed split files and 8 changed routes.
      comment: 'Circular imports widen the impact of changes and disrupt initialization order. Do not add cycles. Existing cycles are baselined.',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    // Keep Node built-ins and npm packages visible to ui-no-* as leaf nodes without traversing them. Pass only src on the command line.
    doNotFollow: { path: 'node_modules' },
    moduleSystems: ['es6', 'cjs'],
    reporterOptions: { text: { highlightFocused: false } },
  },
};
