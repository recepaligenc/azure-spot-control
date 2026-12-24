// Central Tabler icon re-exports — permanent dev-performance fix.
//
// The app imports icons by name. Importing them from the `@tabler/icons-react` BARREL is fine for a
// production build (it tree-shakes to only the used icons), but Vite's DEV dependency pre-bundler
// bundles the WHOLE barrel entry (~4,700 icons) and code-splits it into thousands of `chunk-*.js`
// modules. Opening any page then fires thousands of parallel chunk requests; behind the reverse proxy
// (HTTP/2) that storm collapses into a wave of `net::ERR_FAILED` and a blank screen.
//
// Importing each USED icon from its OWN module keeps Vite's graph to the ~31 icons we actually use — no
// barrel, no chunk explosion, instant dev load. Deep `dist/esm/icons/*.mjs` paths are used because
// @tabler/icons-react 3.x ships no `exports` subpath map; the version is pinned so the path is stable.
// ONE place to add an icon: add its export here, import it from `../icons` everywhere else.
export { default as IconActivity } from '@tabler/icons-react/dist/esm/icons/IconActivity.mjs';
export { default as IconAlertOctagon } from '@tabler/icons-react/dist/esm/icons/IconAlertOctagon.mjs';
export { default as IconAlertTriangle } from '@tabler/icons-react/dist/esm/icons/IconAlertTriangle.mjs';
export { default as IconBell } from '@tabler/icons-react/dist/esm/icons/IconBell.mjs';
export { default as IconBolt } from '@tabler/icons-react/dist/esm/icons/IconBolt.mjs';
export { default as IconBox } from '@tabler/icons-react/dist/esm/icons/IconBox.mjs';
export { default as IconCheck } from '@tabler/icons-react/dist/esm/icons/IconCheck.mjs';
export { default as IconChevronDown } from '@tabler/icons-react/dist/esm/icons/IconChevronDown.mjs';
export { default as IconCircleCheck } from '@tabler/icons-react/dist/esm/icons/IconCircleCheck.mjs';
export { default as IconCloud } from '@tabler/icons-react/dist/esm/icons/IconCloud.mjs';
export { default as IconCoin } from '@tabler/icons-react/dist/esm/icons/IconCoin.mjs';
export { default as IconCopy } from '@tabler/icons-react/dist/esm/icons/IconCopy.mjs';
export { default as IconCpu } from '@tabler/icons-react/dist/esm/icons/IconCpu.mjs';
export { default as IconCreditCard } from '@tabler/icons-react/dist/esm/icons/IconCreditCard.mjs';
export { default as IconCurrencyDollar } from '@tabler/icons-react/dist/esm/icons/IconCurrencyDollar.mjs';
export { default as IconEye } from '@tabler/icons-react/dist/esm/icons/IconEye.mjs';
export { default as IconHistory } from '@tabler/icons-react/dist/esm/icons/IconHistory.mjs';
export { default as IconInfoCircle } from '@tabler/icons-react/dist/esm/icons/IconInfoCircle.mjs';
export { default as IconKey } from '@tabler/icons-react/dist/esm/icons/IconKey.mjs';
export { default as IconLayoutDashboard } from '@tabler/icons-react/dist/esm/icons/IconLayoutDashboard.mjs';
export { default as IconLock } from '@tabler/icons-react/dist/esm/icons/IconLock.mjs';
export { default as IconLogout } from '@tabler/icons-react/dist/esm/icons/IconLogout.mjs';
export { default as IconMail } from '@tabler/icons-react/dist/esm/icons/IconMail.mjs';
export { default as IconMessage } from '@tabler/icons-react/dist/esm/icons/IconMessage.mjs';
export { default as IconMoon } from '@tabler/icons-react/dist/esm/icons/IconMoon.mjs';
export { default as IconPlugConnected } from '@tabler/icons-react/dist/esm/icons/IconPlugConnected.mjs';
export { default as IconReceipt2 } from '@tabler/icons-react/dist/esm/icons/IconReceipt2.mjs';
export { default as IconServer2 } from '@tabler/icons-react/dist/esm/icons/IconServer2.mjs';
export { default as IconServerCog } from '@tabler/icons-react/dist/esm/icons/IconServerCog.mjs';
export { default as IconSettings } from '@tabler/icons-react/dist/esm/icons/IconSettings.mjs';
export { default as IconShieldLock } from '@tabler/icons-react/dist/esm/icons/IconShieldLock.mjs';
export { default as IconSquarePlus } from '@tabler/icons-react/dist/esm/icons/IconSquarePlus.mjs';
export { default as IconUserCircle } from '@tabler/icons-react/dist/esm/icons/IconUserCircle.mjs';
export { default as IconUsers } from '@tabler/icons-react/dist/esm/icons/IconUsers.mjs';
export { default as IconWallet } from '@tabler/icons-react/dist/esm/icons/IconWallet.mjs';
export { default as IconWebhook } from '@tabler/icons-react/dist/esm/icons/IconWebhook.mjs';
export { default as IconWorld } from '@tabler/icons-react/dist/esm/icons/IconWorld.mjs';
export { default as IconX } from '@tabler/icons-react/dist/esm/icons/IconX.mjs';

// Type-only re-export — erased at build time, so it pulls NO runtime barrel chunk.
export type { IconProps } from '@tabler/icons-react';
