# Third-party notices

## Brand artwork (2026-11-16)

Brand marks identify brands returned by the authenticated Core catalog. Artwork sources,
original file hashes and display-only treatments are recorded in
`src/assets/brands/README.md` and `src/assets/logo-sources.json` in the source repository.
The marks remain the property of their respective owners. The software licenses below
do not grant trademark rights. PNS and Vanguard identity mappings were confirmed by
the project owner. Nespresso uses a documented secondary archive; the other newly
added marks come from official assets or the company's university-hosted recruitment PDF.

The operations overview independently adapts the visual hierarchy of shadcn/ui's dashboard-01 section cards and Tremor's BarList, Card, and Progress Bar examples. The local implementation uses the existing React/CSS stack; no upstream source files, demo data, registry packages, or extra dependencies are bundled by this change. The treemap layout remains the project's own proportional geometry implementation.
Design references:
- https://ui.shadcn.com/blocks
- https://ui.shadcn.com/r/styles/new-york-v4/dashboard-01.json
- https://www.tremor.so/docs/visualizations/barlist
- https://www.tremor.so/docs/ui/card
- https://www.tremor.so/docs/visualizations/progress-bar

The login page adapts the React Bits Gradient Waves component by David Haz.
The portal navigation adapts the React Bits Staggered Menu component by David Haz.
Source: https://github.com/DavidHDev/react-bits

The home headline adapts the Layout Text Flip example from Aceternity UI.
Source: https://ui.aceternity.com/components/layout-text-flip

Project and asset cards adapt the pointer-position spotlight technique from React Bits Spotlight Card, with a lightweight CSS effect and no ambient animation.
Source: https://reactbits.dev/components/spotlight-card
Source code: https://github.com/DavidHDev/react-bits/blob/main/src/content/Components/SpotlightCard/SpotlightCard.jsx

The shared StatefulButton adapts the loading-state animation pattern from Aceternity UI's free Stateful Button. It uses controlled request state, existing Motion dependencies, and local CSS instead of Tailwind utilities.
Source: https://ui.aceternity.com/components/stateful-button
Registry: https://ui.aceternity.com/registry/stateful-button.json

The account menu is an independently implemented design adaptation of Ravi Katiyar's User Profile Dropdown on 21st.dev. No 21st component source, external avatars, or demo actions are bundled.
Design reference: https://21st.dev/@ravikatiyar162/components/user-profile-dropdown

The metric and resource cards adapt Aceternity UI's Bento Grid composition. Brand selection adapts the shared-layout selection highlight from Animated Tabs, with native buttons and pressed-state semantics instead of stacked tab panels. Both adaptations use the project's existing Motion dependency and local CSS.
Sources: https://ui.aceternity.com/components/bento-grid and https://ui.aceternity.com/components/tabs
Registries: https://ui.aceternity.com/registry/bento-grid.json and https://ui.aceternity.com/registry/tabs.json

The horizontal brand browser adapts the native scrolling, scroll-edge detection, and previous/next controls from Aceternity UI's free Apple Cards Carousel. Local additions support mouse dragging without accidental selection, keyboard focus, and reduced motion; Next.js image and expanding-card demo code are not included.
Source: https://ui.aceternity.com/components/apple-cards-carousel
Registry: https://ui.aceternity.com/registry/apple-cards-carousel.json

The MIT + Commons Clause notice below applies to the React Bits adaptations.

MIT + Commons Clause License Condition v1.0

Copyright (c) 2026 David Haz

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, and distribute the Software as part of an application, website, or product, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

## Commons Clause Restriction

You may use this Software, including for any commercial purpose, so long as you do not sell, sublicense, or redistribute the components themselves-whether alone, in a bundle, or as a ported version.

## No Warranty

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Download brand discovery (2026-10-21)

The default download discovery view is an independent React/CSS implementation of the
seamless logo-marquee pattern, with local brand assets and the portal's authenticated
catalog. Design references: React Bits Logo Loop, Aceternity Infinite Moving Cards /
Expandable Cards, and 21st Marquee Logo Scroller. No registry source or demo logos were
copied; no new runtime dependencies were added. Uiverse's cards/tooltips catalog was
also reviewed for microinteraction ideas.

- https://reactbits.dev/animations/logo-loop
- https://ui.aceternity.com/components/infinite-moving-cards
- https://ui.aceternity.com/components/expandable-card
- https://21st.dev/%40ravikatiyar162/components/marquee-logo-scroller
- https://uiverse.io/elements
