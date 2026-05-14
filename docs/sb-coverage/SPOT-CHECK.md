# NON-APPLICABLE spot-check sample

Stratified random sample (seed=42), 5 issues per reason category.
Each row shows: title + first 280 chars of body + per-issue verdict.
Generated programmatically from `docs/sb-coverage/sb-coverage.csv`
and `/tmp/sb-issues/*.json`. To regenerate, see classify.py.

## StackBlitz editor / website / billing — not part of runtime (721 issues; sampling 5)

### #1970 [open] files
> ### Describe the bug  i cant add more than 4 folders    ### Link to the blitz that caused the error  https://stackblitz.com/edit/stackblitz-starters-c3n2avyp?file=README.md  ### Steps to reproduce  just get many folders and then you cant make a folder  ### Expected behavior  wont

**Verdict:** matches the reason category — StackBlitz editor / website / billing — not part of runtime

### #599 [closed] WebContainer is in Beta
> ### Describe the bug  Not working!!!  ### Link to the blitz that caused the error  https://stackblitz.com/edit/angular-ququej?file=src/app/app.component.ts  ### Steps to reproduce  ![Screenshot (1)](https://user-images.githubusercontent.com/90380466/154888385-bf01c020-99d1-4c77-a

**Verdict:** matches the reason category — StackBlitz editor / website / billing — not part of runtime

### #243 [closed] 1
> **Describe the bug:** <!-- A clear and concise description of what the bug is. -->  **Link to the blitz that caused the error** https://stackblitz.com/github/vercel/next.js/tree/canary/examples/with-styled-components  **Steps to reproduce:** <!-- Steps to reproduce the beh

**Verdict:** matches the reason category — StackBlitz editor / website / billing — not part of runtime

### #1123 [closed] Monorepo Intellisense Broken
> ### Describe the bug  There appears to be a bug where the Intellisense features with TypeScript are not loading correctly in a monorepo project. In this monorepo I have a package which has two folders: `src/` and `scripts/`. Each folder has it's own `tsconfig.json` and I expect

**Verdict:** matches the reason category — StackBlitz editor / website / billing — not part of runtime

### #950 [closed] Visual isn't showing 
> ### Describe the bug  It is not showing the visuals of my code and is just saying booting webcontainer  ### Link to the blitz that caused the error  https://stackblitz.com/edit/vitejs-vite-uwjsh8?file=index.html  ### Steps to reproduce  just look to the right i guess  ### Expecte

**Verdict:** matches the reason category — StackBlitz editor / website / billing — not part of runtime


## Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification (610 issues; sampling 5)

### #892 [open] [nitro] [dev] [unhandledRejection] TypeError: i.consume is not a function  
> ### Describe the bug  When a fresh nuxt3 instance (version rc12) with Firebase, I get the following error:  `[nitro] [dev] [unhandledRejection] TypeError: i.consume is not a function`  I have the exact same setup in my local system and I am able to run my code without any i

**Verdict:** matches the reason category — Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification

### #528 [closed] Phone-start.html
> <html> <head>     <meta name="viewport" content="width=device-width">          <script src=file:///android_asset/app.js></script>     <script src="file:///android_asset/Libs/JQuery.js"></script>     <script src="file:///android_asset/Libs/Flot.js"></script> </head> 	 <sc

**Verdict:** matches the reason category — Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification

### #387 [closed] Project not running
> ### Describe the bug  The project is not running - the web container remains stuck at "Running start command" despite the terminal showing a complete successful build and indicates that the server is running "** Angular Live Development Server is listening on localhost:4200, open

**Verdict:** matches the reason category — Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification

### #1936 [open] Rikatir
> ### Describe the bug  // واجهة موقع دردشة ذكاء اصطناعي - نسخة مبدئية شبيهة بـ ChatGPT  import { useState } from 'react';  export default function RikatirChat() { const [messages, setMessages] = useState([ { sender: 'bot', text: 'مرحبًا! أنا مساعد Rikatir الذكي. كيف أقدر أساعدك؟' 

**Verdict:** matches the reason category — Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification

### #339 [closed] N.BrotliEncoder is not a constructor
> ### Describe the bug  Trying to use Brotli compression (via `compression-webpack-plugin`) in StackBlitz Node container results in an error:  ``` N.BrotliEncoder is not a constructor ```  ### Link to the blitz that caused the error  https://stackblitz.com/edit/stackblitz

**Verdict:** matches the reason category — Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification


## Browser-detection / browser-specific UI — we don't gate on browser (45 issues; sampling 5)

### #1505 [open] Safari and Firefox issues with Stackblitz
> ### Describe the bug  https://ibb.co/KNjgRZ7 https://ibb.co/6yNWG2g   I am on a DNS Controller and every time I load this readme it'll show give me some type of error. I've tried on Safari and Firefox both. I allowlisted the website as well but it didn't work on full bypass.  

**Verdict:** matches the reason category — Browser-detection / browser-specific UI — we don't gate on browser

### #1248 [closed] invalid array length
> ### Describe the bug  doing the ls command outputs "invalid array length"  ### Link to the blitz that caused the error  https://codedit.is-an.app/  ### Steps to reproduce  1. open terminal 2. type ls 3. get the error now?  ### Expected behavior  ls lists files  ### Parity with 

**Verdict:** matches the reason category — Browser-detection / browser-specific UI — we don't gate on browser

### #204 [closed] StackBlitz v2 Beta currently works in Chrome and Chromium-based browsers. We’re hoping to add support for more browsers 
> **Describe the bug:** <!-- A clear and concise description of what the bug is. -->  **Link to the blitz that caused the error** https://stackblitz.com/edit/http-server-9fmg5w  **Steps to reproduce:** <!-- Steps to reproduce the behavior: --> 1. Go to '...' 2. Click on '.

**Verdict:** matches the reason category — Browser-detection / browser-specific UI — we don't gate on browser

### #162 [closed] FireFox support
> **Describe the bug:** I opened a link in my primary browser, firefox, got told my browser was "Incompatible"  **Link to the blitz that caused the error:** n/a  **Steps to reproduce:**  1. have firefox 2. open any link for stackblitz v2 beta  **Expected behavior:**  it

**Verdict:** matches the reason category — Browser-detection / browser-specific UI — we don't gate on browser

### #527 [closed] Firefox not supported for webcontainer
> ### Describe the bug  When I open the link in Firefox browser, I get the following error.  `WebContainers currently work in Chrome and Chromium-based browsers. We’re hoping to add support for more browsers as they implement the necessary Web Platform features.`  ### Link to the

**Verdict:** matches the reason category — Browser-detection / browser-specific UI — we don't gate on browser


## GitHub auth flow — we use isomorphic-git directly without UI (43 issues; sampling 5)

### #1229 [open] The Browser Tab closes without prompting to save changes.
> ### Describe the bug  When accidentally clicking the browser tab close button, the tab closes without prompting to save changes, thus causing the loss of all the unsaved changes in the workspace.  ### Steps to reproduce  1. Open a Webcontainer 2. Try to close the tab while

**Verdict:** matches the reason category — GitHub auth flow — we use isomorphic-git directly without UI

### #1249 [closed] Framework support for [BUN]
> ### Describe the solution you'd like  Ok, I know that Bun is not a framework. But: Is there a plan to use Bun as a runtime for webContainers? Would it be possible?  Thanx!  ### Provide a link to a GitHub repo containing an example of the framework  https://bun.sh/  ### Additio

**Verdict:** matches the reason category — GitHub auth flow — we use isomorphic-git directly without UI

### #1780 [closed] his art work got workflow
> https://github.com/Lisprez/so_stupid_search/commit/46c7c2d4d8156ae1672b3d9380d6bea944d57ac6

**Verdict:** matches the reason category — GitHub auth flow — we use isomorphic-git directly without UI

### #2030 [open] Framework support for Hugo
> ### Describe the solution you'd like  https://gohugo.io  ### Provide a link to a GitHub repo containing an example of the framework  https://github.com/gohugoio/hugoDocs  ### Additional context  _No response_

**Verdict:** matches the reason category — GitHub auth flow — we use isomorphic-git directly without UI

### #326 [closed] Import github repo error with ref/heads/master
> ### Describe the bug  When I try to import my github repo it thows an error, for the node web container thing. It says "could not resolve reference ...  ref/heads/master", but is that maybe because this repo doesn't have a "master", just a "main" branch?  ### Link to the blit

**Verdict:** matches the reason category — GitHub auth flow — we use isomorphic-git directly without UI


## Empty / one-word title — no detail (18 issues; sampling 5)

### #2069 [closed] delr
> **Is your feature request related to a problem? Please describe:** <!-- A clear and concise description of what the problem is. Ex. I'm always frustrated when [...] -->  **Describe the solution you'd like:** <!-- A clear and concise description of what you want to happen. -->  **

**Verdict:** matches the reason category — Empty / one-word title — no detail

### #559 [closed] bug 
> ### Describe the bug  please fix itadssadsffdsssadfghmnghfdsdafgmnghfdsewaesfnmbgfdseafgnbgdfewadfgnbmnnhgfdew  ### Link to the blitz that caused the error  https://stackblitz.com/run?file=src%2Fapp%2Fapp.module.ts  ### Steps to reproduce  dsadfasddsdwasfvdfdsvbdfsCFGDSAsdmnghfde

**Verdict:** matches the reason category — Empty / one-word title — no detail

### #1917 [closed] FCC
> **Is your feature request related to a problem? Please describe:** <!-- A clear and concise description of what the problem is. Ex. I'm always frustrated when [...] -->  **Describe the solution you'd like:** <!-- A clear and concise description of what you want to happen. -->  **

**Verdict:** matches the reason category — Empty / one-word title — no detail

### #430 [closed] Leee
> **Is your feature request related to a problem? Please describe:** <!-- A clear and concise description of what the problem is. Ex. I'm always frustrated when [...] -->  **Describe the solution you'd like:** <!-- A clear and concise description of what you want to happen. -->  **

**Verdict:** matches the reason category — Empty / one-word title — no detail

### #712 [closed] test
> ### Describe the bug  test  ### Link to the blitz that caused the error  https://stackblitz.com/edit/node-bvbnbr?file=index.js  ### Steps to reproduce  ttt  ### Expected behavior  ttt  ### Parity with Local  - [X] I have [run the project in my local machine](https://github.com/st

**Verdict:** matches the reason category — Empty / one-word title — no detail


## User question — not a bug (17 issues; sampling 5)

### #1236 [open] Question: how can the values provided by process.platform and process.arch better reflect the underlying system
> Thank you for all your work on WebContainers, they are really exciting technology. My thoughts below are about (hopefully) making the use of native modules slightly easier for the multiple parties involved.  The value currently provided by `process.arch` is always `x64` and the

**Verdict:** matches the reason category — User question — not a bug

### #46 [open] Docs: npm plans relating to native binaries and postinstall scripts
> Hello, the "Limitations" > "Native binaries and NPM postinstall scripts" section of this repo's README contains the statement that there are "no plans on remediating the behavior".  https://github.com/stackblitz/webcontainer-core/blob/main/README.md#limitations  If you weren'

**Verdict:** matches the reason category — User question — not a bug

### #1321 [open] Hijack iframe console log
> I'm running a React app in a webcontainer that has some console.log's scattered around. Unfortunately I'm not able to display this output in my app, it just goes into the devtools console of the browser (since its the underlying iframe doing the logging).   Is there a way to in

**Verdict:** matches the reason category — User question — not a bug

### #1349 [closed] there is a bug in the tutorial 
> ### Describe the bug  Component ProductAlertsComponent is standalone, and cannot be declared in an NgModule. Did you mean to import it instead?  ### Link to the blitz that caused the error  https://stackblitz.com/edit/bjymy2?file=src%2Fapp%2Fapp.module.ts,src%2Fapp%2Fproduct-list

**Verdict:** matches the reason category — User question — not a bug

### #612 [closed] How to use postman for network requests for node webcontainers
> ### Describe the bug  I just tried a simple express js project and made one test API, it works fine in the browser but when I use some API client like postman it returns some weird values. Is there any way to get the proper response.  ### Link to the blitz that caused the error  

**Verdict:** matches the reason category — User question — not a bug


## StackBlitz git/commit UI (10 issues; sampling 5)

### #1030 [closed] [CodeFlow] GitHub branch checkout
> ### Describe the bug  When working with a GitHub repository in CodeFlow, the source control tab exhibits some incorrect behavior.  First, CodeFlow incorrectly claims the user needs to create a new branch to commit changes. While this may be intentional design, it would be muc

**Verdict:** matches the reason category — StackBlitz git/commit UI

### #979 [closed] pr.new ... no can't start an http-server and no preview
> ### Describe the bug  I want to edit and preview a Web page. I can use pr.new but can't start an http-server and have no preview of the existing Web page. There just isn't any documentation out there.  ### Link to the blitz that caused the error  https://stackblitz.com/~/github.c

**Verdict:** matches the reason category — StackBlitz git/commit UI

### #954 [closed] Prisma can't generate in Codeflow
> ### Describe the bug  Installation of dependencies fails when Prisma wants to generate the types. Error is: ```bash prisma generate  prisma:warn Prisma failed to detect the libssl/openssl version to use, and may not work as expected. Defaulting to "openssl-1.1.x". Please man

**Verdict:** matches the reason category — StackBlitz git/commit UI

### #772 [open] error 403 during commit
> ### Describe the bug  i can not commit the change in repo  ### Link to the blitz that caused the error  https://stackblitz.com/edit/github-4g6fmb?file=README.md,test.js  ### Steps to reproduce  folk the repo and then import github repo add a new file  and then commit  => erro

**Verdict:** matches the reason category — StackBlitz git/commit UI

### #1280 [open] Stackblitz Repositories - Automatically add commit message & autosync option
> **Is your feature request related to a problem? Please describe:** In Stackblitz repositories, please add an option to automatically generate commit messages without requiring to installing 3rd party addons. I need to be able to sync with github with a single click, without bein

**Verdict:** matches the reason category — StackBlitz git/commit UI


## CORS — depends on consumer host page COOP/COEP (10 issues; sampling 5)

### #1423 [open] Cors issue on Safai
> ### Describe the bug  Container never load node dependancies because something is blocked by cors  [Error] Cancelled load to https://nuxt-ui-mxzpui.stackblitz.io/_relay_ because it violates the resource's Cross-Origin-Resource-Policy response header. [Error] Failed to load res

**Verdict:** matches the reason category — CORS — depends on consumer host page COOP/COEP

### #982 [closed] how to change the host of localhost server
> https://localhost5173-3ca0--5173.local-corp.webcontainer.io/ when i create a vite server , i can visit it on this host,but couse CORS i want to change the host like *****.com

**Verdict:** matches the reason category — CORS — depends on consumer host page COOP/COEP

### #1756 [open] The resource at “https://stackblitz.firebaseio.com/.lp?start=t&ser=78885602&cb=49&v=5” was blocked due to its Cross-Orig
> ### Describe the bug  The app does not work on Firefox.  I don't like using Chrome because it steals all my data.  Can you please support Firefox?  ### Link to the blitz that caused the error  https://stackblitz.com/edit/sb1-zsib5y44  ### Steps to reproduce  Just try to run the a

**Verdict:** matches the reason category — CORS — depends on consumer host page COOP/COEP

### #1237 [open] Question regarding working of cors in express node.js webcontainer
> I am pretty new to web dev and was messing around with APIs and Cors policy, that's when I created an express node.js web container to test out `'Access-Control-Allow-Origin'` and some other headers.  So, I created an API express server with middleware like this, running on por

**Verdict:** matches the reason category — CORS — depends on consumer host page COOP/COEP

### #869 [open] CORS issue on EngineBlock project
> ### Describe the bug  From a Discord user:  I was  following the docs for opening a GitHub project in StackBlitz https://developer.stackblitz.com/guides/user-guide/importing-projects#import-from-github. I realized the error occurs when I add the username and repository name to 

**Verdict:** matches the reason category — CORS — depends on consumer host page COOP/COEP


## StackBlitz preview pane UX — we use Service Worker intercept (8 issues; sampling 5)

### #1725 [closed] The preview url is not showing the project started in web container but redirect to the parent url
> ### Describe the bug  When I launch a server inside a parent view, I got this url:   https://k03e2io1v3fx9wvj0vr8qd5q58o56n-fkdo--3111--d20a0a75.local-corp.webcontainer-api.io  When I copy/paste this url on my browser instead of showing the site launch in the container, he asked 

**Verdict:** matches the reason category — StackBlitz preview pane UX — we use Service Worker intercept

### #2020 [open] blank screen
> <img width="843" height="471" alt="Image" src="https://github.com/user-attachments/assets/c2d91d41-c031-4c0f-81e9-86d028fd40cd" />  this shows up after generating a site on bolt and i try to open it on a new tab.

**Verdict:** matches the reason category — StackBlitz preview pane UX — we use Service Worker intercept

### #689 [open] Changing slug in Node projects kills preview window and terminal
> ### Describe the bug  When the slug is changed, the preview window reverts to the pre-boot window, displaying "Booting container". The address bar and refresh button in the preview window are disabled. Clicking the "Connect respository" button also shows the old slug instead of

**Verdict:** matches the reason category — StackBlitz preview pane UX — we use Service Worker intercept

### #1087 [open] Opening the preview URL in a standalone tab ask to connect to a StackBlitz project even if the origin is not stackblitz 
> ### Describe the bug  At SvelteLab we use the webcontainer api package to run a Sveltekit project in the browser. Given that sometimes it's necessary to open the project in another tab we added this ability to our UI.  But sometimes if I try to open in the new tab I get prompte

**Verdict:** matches the reason category — StackBlitz preview pane UX — we use Service Worker intercept

### #2050 [closed] Struggling with this basic issue - Unable to see preview URL in a new tab while developing locally
> Hey guys, I am trying to develop an app using webcontainer. I am able to see the preview in the iframe but when I open it in a new tab, it redirects me to localhost:3000/webcontainer/connect/<sessionid> which returns 404  I even tried credentialless method and also tried cloning 

**Verdict:** matches the reason category — StackBlitz preview pane UX — we use Service Worker intercept


## External-network from browser — same constraint StackBlitz has (8 issues; sampling 5)

### #358 [closed] Using node-fetch custom headers ends with a socket hang up error
> ### Describe the bug  When using some API eg (`https://agify.io/`) with non-standard (at least that's my observation) HTTP headers there is an error in the Stackblitz console.  I came across this when I was trying to use SDK that internally uses an `Auth-token` header and I m

**Verdict:** matches the reason category — External-network from browser — same constraint StackBlitz has

### #1548 [open] "Error: socket hang up" on attempting to connect to Slack API 
> ### Describe the bug  I've been attempting to use Bolt.new to create a Slack Bot that's essentially a clone of [this app](https://e07spv6ga68-hum1pfyo.slack.com/marketplace/AM1QJPN22-lunch-roulette). Unfortunately it's reached an impasse with this socket hang up error on connecti

**Verdict:** matches the reason category — External-network from browser — same constraint StackBlitz has

### #1309 [open] Error trying to define YAML Schema: Unable to load schema from 'http://json-schema.org/draft-06/schema': socket hang up
> ### Describe the bug  When creating a YAML Schema usually we start with something like that in a _schema.json file:  ```json {     "$schema": "http://json-schema.org/draft-06/schema#" } ```  But when writing on StackBlitz I got that error:  `Unable to load schema from '

**Verdict:** matches the reason category — External-network from browser — same constraint StackBlitz has

### #1364 [closed] Can't fetch from third-party domain (`UND_ERR_SOCKET` error)
> ### Describe the bug  When trying to fetch from a domain other than stackblitz[dot]com using the `fetch` API globally available in Node, we get the following error:  ```shell TypeError: fetch failed     at _0x28682a (https://stackblitzstarters9mscrr-151h.w-credentialless-st

**Verdict:** matches the reason category — External-network from browser — same constraint StackBlitz has

### #1661 [open] Prisma generate and install fails
> >prisma generate  prisma:warn Prisma failed to detect the libssl/openssl version to use, and may not work as expected. Defaulting to "openssl-1.1.x". Please manually install OpenSSL and try installing Prisma again. prisma:warn Prisma doesn't know which engines to download for

**Verdict:** matches the reason category — External-network from browser — same constraint StackBlitz has


## StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly (7 issues; sampling 5)

### #1503 [open] How to build files tree with Binary file?How to switch npm registry when install？
> How to build files tree with Binary file? How to switch npm registry when install？

**Verdict:** matches the reason category — StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly

### #675 [closed] Stackblitz Angular projects ignore proxy.conf.json
> ### Describe the bug  When creating a `proxy.conf.json` file, angular (really Webpack dev server) handles re-writing the urls so that, for example, if I navigate to `/api/...` I can setup the `proxy.conf.json` file to rewrite that to a different url. Angular projects in Stackblit

**Verdict:** matches the reason category — StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly

### #1518 [open] Is there a way to not use Stackblitz's proxy (avoid CORS issues when downloading binaries)
> I'm trying to develop an application which requires some native linux binaries in order to run. When pulling the npm dependencies, the binaries which would usually get downloaded automatically as part of the installation process, do not get pulled into node_modules.  What I tr

**Verdict:** matches the reason category — StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly

### #1037 [closed] Unable to get package
> ### Describe the bug  Hello developers,  I try it today but be unable to get packages.  Include `registry.npmjs.com`(RAW) and `registry.npmmirror.com`(CDN)  report `WARN  GET https://registry.npmmirror.com/@types/react-dom/-/react-dom-18.0.11.tgz error (ECONNRESET). `  

**Verdict:** matches the reason category — StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly

### #2090 [open] npm install resolves `bn.js` to `https://nr.staticblitz.com/bn.js` and fails
> ## Describe the bug  In a WebContainer-based app host, `npm install` fails for dependency trees that include `bn.js`. During install, the package appears to be resolved as:  ``` https://nr.staticblitz.com/bn.js ```  instead of being fetched as a normal npm package/tarball, and th

**Verdict:** matches the reason category — StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly


## Spam / placeholder (4 issues; sampling 5)

### #459 [closed] asdfadfs

**Verdict:** matches the reason category — Spam / placeholder

### #473 [closed] Sample Project Crashing
> ### Describe the bug  Generating browser application bundles (phase: setup)...(node:6) UnhandledPromiseRejectionWarning: Error: The Angular Compiler requires TypeScript >=4.4.2 and <4.5.0 but 4.5.3 was found instead.     at checkVersion (file:///home/projects/phhihs--run/node_mo

**Verdict:** matches the reason category — Spam / placeholder

### #285 [closed] Platilla
> **Is your feature request related to a problem? Please describe:** <!-- A clear and concise description of what the problem is. Ex. I'm always frustrated when [...] -->  **Describe the solution you'd like:** <!-- A clear and concise description of what you want to happen. -->  **

**Verdict:** matches the reason category — Spam / placeholder

### #370 [closed] Sed alias deserunt e
> ### Describe the bug  Reprehenderit et fu  ### Link to the blitz that caused the error  Dolores consectetur  ### Steps to reproduce  Deserunt ut est quae  ### Expected behavior  Saepe in doloremque   ### Screenshots  Officiis non ullam f  ### Platform  Omnis ab iste ipsum  ### Ad

**Verdict:** matches the reason category — Spam / placeholder


## StackBlitz `jsh` shell or xterm UI — we use rust shell + consumer's terminal (4 issues; sampling 5)

### #858 [closed] jsh: permission denied: vite
> ### Describe the bug  Trying to run my GitHub repo that is based on Vite but I only get `jsh: permission denied: vite` when I try tun it  Url to repo: [https://github.com/colorsofcode/pong-typescript-game-development](https://github.com/colorsofcode/pong-typescript-game-develop

**Verdict:** matches the reason category — StackBlitz `jsh` shell or xterm UI — we use rust shell + consumer's terminal

### #1464 [open] Terminal & browser window are not working
> ### Describe the bug  Terminal window must load properly so I can run the npm commands to run this sample project. Also preview window must work to display application UI after npm app compilation.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/stackbl

**Verdict:** matches the reason category — StackBlitz `jsh` shell or xterm UI — we use rust shell + consumer's terminal

### #1929 [open] How to automatically execute the `npm install` operation in the terminal after starting the `jsh` terminal.
> How to automatically execute the `npm install` operation in the terminal after starting the `jsh` terminal.  I want the project to automatically run `pnpm i && pnpm dev` to view the preview effect after loading, without the need for manual operation.  <img width="509" height="373

**Verdict:** matches the reason category — StackBlitz `jsh` shell or xterm UI — we use rust shell + consumer's terminal

### #1200 [closed] Failed to load web container. Unable to write in terminal window 
> Failed to load web container. Unable to write in terminal window

**Verdict:** matches the reason category — StackBlitz `jsh` shell or xterm UI — we use rust shell + consumer's terminal


## Spam / off-topic (3 issues; sampling 5)

### #210 [closed] Save the Children, please donate #1$ to save the children so that we can feed an house ,clothe,an medicate the children 
> **Is your feature request related to a problem? Please describe:** <!-- A clear and concise description of what the problem is. Ex. I'm always frustrated when [...] -->  **Describe the solution you'd like:** <!-- A clear and concise description of what you want to happen. -->  **

**Verdict:** matches the reason category — Spam / off-topic

### #797 [closed] [FR] Disable all Firebase related noise/spam messages config
> **Is your feature request related to a problem? Please describe:** Recently, around 25K lines of unexplained Firebase code have been added to WC. They print fetch errors, and non stop WebSocket connections and frames. This impedes our ability to develop apps that do not rely on 

**Verdict:** matches the reason category — Spam / off-topic

### #731 [closed] Radio Teck FM Streaming 
> Welcome to

**Verdict:** matches the reason category — Spam / off-topic


## Generic boot failure — depends on host environment (3 issues; sampling 5)

### #1181 [closed] Failed to boot WebContainer
> I was going to make a react project using **Vite**. But I'm getting "Failed to boot WebContainer" error.

**Verdict:** matches the reason category — Generic boot failure — depends on host environment

### #1399 [open] Failed To Boot WebContainer
> ### Describe the bug  Cannot run the project because the terminal cannot be used. On the output side the notification 'Failed to boot webcontainer' appears.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/stackblitz-starters-xypdua?description=Starter%2

**Verdict:** matches the reason category — Generic boot failure — depends on host environment

### #646 [closed] Failed to boot web container
> ### Describe the bug  failed to boot web container after fork.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/angular-9jhtrs?file=src%2Fapp%2Fapp.module.ts  ### Steps to reproduce  fork project  ### Expected behavior  project loads  ### Parity with Loca

**Verdict:** matches the reason category — Generic boot failure — depends on host environment


## StackBlitz fork-from-github image copy (2 issues; sampling 5)

### #787 [closed] Images lost when creating a GitHub repo
> ### Describe the bug  I open and forked https://stackblitz.com/github/littlesticksdev/odyssey-theme/tree/main/theme?file=README.md and then connected to github, creating a new repo  The images in /public/assets/images went missing  ![image](https://user-images.githubusercont

**Verdict:** matches the reason category — StackBlitz fork-from-github image copy

### #677 [closed] Images fail to copy when forking a blitz imported from github
> ### Describe the bug  Forking a blitz imported from Github fails to copy the images to the forked blitz. The image files do appear but seem have no content in them. It's odd because you can view the images in the embedded editor, but they won't load in the browser. When trouble

**Verdict:** matches the reason category — StackBlitz fork-from-github image copy


## Editor IntelliSense — not part of runtime (2 issues; sampling 5)

### #1078 [closed] Intellisense doesn't show suggestions for standard Node.js modules
> ### Describe the bug  ![изображение](https://github.com/stackblitz/webcontainer-core/assets/31481176/f09b47ec-7e0a-44bf-87d6-53218947e759)   ### Link to the blitz that caused the error  https://stackblitz.com/edit/bug-vn9bmo?file=index.mjs  ### Steps to reproduce  1. Go to https

**Verdict:** matches the reason category — Editor IntelliSense — not part of runtime

### #1059 [open] Sveltekit project does not have intellisense when using typescript
> ### Describe the bug  Sveltekit project does not have intellisense when using typescript:    ### Link to the blitz that caused the error  https://stackblitz.com/edit/node-6iwicg?file=src/routes/+page.svelte  ### Steps to reproduce  Open the link, and see how there is no intelli

**Verdict:** matches the reason category — Editor IntelliSense — not part of runtime


## Generic UI (1 issues; sampling 5)

### #158 [closed] BUG: installing dependencies fails
> **Describe the bug:** <!-- A clear and concise description of what the bug is. --> Trying to install any dependenc with `yarn` or  `nom` fails.  ``` yarn add ylq warn preInstall No description field warn preInstall No repository field warn preInstall No license field ┌ [

**Verdict:** matches the reason category — Generic UI


## Empty / non-English / spam title (1 issues; sampling 5)

### #160 [closed] ่
> ิ

**Verdict:** matches the reason category — Empty / non-English / spam title


## StackBlitz file rename UI (1 issues; sampling 5)

### #197 [closed] Tweetsak
> **Describe the bug:** <!-- A clear and concise description of what the bug is. -->  **Link to the blitz that caused the error** https://stackblitz.com/edit/node-trbyoi  **Steps to reproduce:** <!-- Steps to reproduce the behavior: --> 1. Go to '...' 2. Click on '....' 3

**Verdict:** matches the reason category — StackBlitz file rename UI


## StackBlitz file rename UI bug (1 issues; sampling 5)

### #198 [closed] Renaming a file deletes the contents of the file
> **Describe the bug:** <!-- A clear and concise description of what the bug is. --> Renaming a file deletes the contents of the file  **Link to the blitz that caused the error** https://stackblitz.com/edit/nextjs-pztdkr?file=pages%2Fapi%2Fasdf.js  **Steps to reproduce:** <

**Verdict:** matches the reason category — StackBlitz file rename UI bug


## StackBlitz file save UI (1 issues; sampling 5)

### #199 [closed] File doesn't updates even after saving
> **Describe the bug:** I was working on a new node project, It was working all good initially but after few changes, the files weren't updating.  I came to know about the problem when my current code changes didn't reflect when I ran `cat index.js` to see the contents on index f

**Verdict:** matches the reason category — StackBlitz file save UI


## Browser open failure — UI (1 issues; sampling 5)

### #258 [closed] Failure to open the browser
> ### Describe the bug  When I set up a new project it works as expected the first few times. Then, it stops opening the browser and there is a message in yhte console  ```[Browsersync] Couldn't open browser (if you are using BrowserSync in a headless environment, you might want 

**Verdict:** matches the reason category — Browser open failure — UI


## URL parsing in user code; we expose URL global (1 issues; sampling 5)

### #273 [closed] URL parsing error
> ### Describe the bug  When running a vite project (https://stackblitz.com/edit/node-bpzuhi) I ran into an `Invalid URL` error. Digging a little deeper, it looks like stackblitz doesn't support urls with relative:/// as the base even though node does.    ### Link to the blit

**Verdict:** matches the reason category — URL parsing in user code; we expose URL global


## StackBlitz commit UI (1 issues; sampling 5)

### #318 [closed] Specified Git commit message ignored
> ### Describe the bug  When commiting, the default commit message (e.g., 2 files modified) is used instead of the specified one.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/vite-vue2-prismic-blog-demo  ### Steps to reproduce  1. Go to blitz. 2. Edit 

**Verdict:** matches the reason category — StackBlitz commit UI


## StackBlitz preview pane UX — we use SW (1 issues; sampling 5)

### #320 [closed] Nothing happens on clicking "Open In new Window"
> ### Describe the bug  Nothing happens on clicking "Open In new Window"  ### Link to the blitz that caused the error  https://stackblitz.com/edit/node-t5ooxw  ### Steps to reproduce  click on button in top right  ### Expected behavior  opening in new window  ### Screenshots  _No r

**Verdict:** matches the reason category — StackBlitz preview pane UX — we use SW


## Brave browser detection — UI (1 issues; sampling 5)

### #342 [closed] WebContainers says "Incompatible Web Browser" in Brave Browser
> ### Describe the bug  All WebContainer reliant projects in beta (Next.js, Nuxt, Node.js, GraphQL) show "Incompatible Web Browser" messaging in the preview area for Brave browser: `Version 1.30.87 Chromium: 94.0.4606.71 (Official Build) (x86_64)`. I also tested a project in a priv

**Verdict:** matches the reason category — Brave browser detection — UI


## Electron is desktop-only — out of scope (1 issues; sampling 5)

### #347 [closed] Framework support for electron
> Is it possible to run the electron program through webcontainer? I wonder if I can expose the browser window shown within the electron to the user browser.

**Verdict:** matches the reason category — Electron is desktop-only — out of scope


## Editor UI for Angular — not part of runtime (1 issues; sampling 5)

### #383 [closed] Angular.io "ready-made sample project in StackBlitz" opens as a Node.js project on StackBlitz. No Angular Generator!
> ### Describe the bug  Angular.io "ready-made sample project in StackBlitz" opens as a Node.js project on StackBlitz Dashboard. No Angular Generator is available. No hot reload.  Possible problem with ready-made sample project from Angular.io.    ### Link to the blitz th

**Verdict:** matches the reason category — Editor UI for Angular — not part of runtime


## Generic (1 issues; sampling 5)

### #405 [closed] Running start command indefinitely
> ### Describe the bug  Attempting to run the Angular tutorial from https://angular.io/start in Chrome Version 95.0.4638.69 The code compiles successfully but the preview is stuck indefinitely at the "Running start command" level.  The browser console shows the following errors:

**Verdict:** matches the reason category — Generic


## Browser detection on Android tablet (1 issues; sampling 5)

### #447 [closed] Incompatible Web Browser on Android 11 Tablet
> ### Describe the bug  Using the Vanilla Vite template on a Samsung Galaxy S7 and latest chrome browser.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/vitejs-vite-3scisj  ### Steps to reproduce  1. Open stackblitz vite vanilla template on a Ga

**Verdict:** matches the reason category — Browser detection on Android tablet


## Editor TypeScript — runtime exposes correct .d.ts via dist (1 issues; sampling 5)

### #628 [closed] NGCC issue
> ### Describe the bug  This setup is an exact replication of my actual Angular app's drag and drop setup but breaks when including the CDK's CdkVirtualScrollViewport.  ``` Error: node_modules/@angular/cdk/scrolling/virtual-scroll-viewport.d.ts:20:22 - error NG6003: Appears in t

**Verdict:** matches the reason category — Editor TypeScript — runtime exposes correct .d.ts via dist


## StackBlitz UI notification — editor concern (1 issues; sampling 5)

### #649 [closed] Should ports in use icon show a notification?
> ### Describe the bug  The "ports in use" icon alway has a notification. There appears to be no way to clear it.   Arguably the default port allocation is not  very interesting an not worth our attention.  Especially as we don;t need ot use it directly given the nice button to o

**Verdict:** matches the reason category — StackBlitz UI notification — editor concern


## Web Serial API — browser, not us (1 issues; sampling 5)

### #663 [closed] Chrome: Web Serial API is not Available
> ### Describe the bug  I am trying to use the web serial API in chrome but get the error  ```[Violation] Permissions policy violation: serial is not allowed in this document.```  and  ```Uncaught (in promise) DOMException: Failed to execute 'requestPort' on 'Serial': Access 

**Verdict:** matches the reason category — Web Serial API — browser, not us


## Online database connection — depends on app (1 issues; sampling 5)

### #679 [closed] don't connect to online database
> ### Describe the bug  I have an online database (planetscale.com) with a single table and a single record. This proyect works perfectly on my desk but in the editor it doesn't [work ![error](https://user-images.githubusercontent.com/94913839/165005502-77598c34-385a-48d9-b070-66

**Verdict:** matches the reason category — Online database connection — depends on app


## Firefox cmd+K shortcut (1 issues; sampling 5)

### #716 [closed] cmd + K to clear terminal focus search bar in firefox
> ### Describe the bug  When pressing cmd+K in terminal it clears the terminal but also focuses the searchbar in Firefox. Can this default functionality of opening search bar be disabled when we are on StackBlitz website.  ### Link to the blitz that caused the error  https://stackb

**Verdict:** matches the reason category — Firefox cmd+K shortcut


## Generic — closed without resolution (1 issues; sampling 5)

### #763 [open] Unable to update static/img/favicon.ico
> ### Describe the bug  If I: 1) change the favicon.ico file outside of stackblitz 2) push the change the github 3) do a pull in the stackblitz editor the favicon.ico is not updated.     ### Link to the blitz that caused the error  https://stackblitz.com/edit/athenian-cs?file

**Verdict:** matches the reason category — Generic — closed without resolution


## Chrome-Android browser detection (1 issues; sampling 5)

### #810 [closed] WebContainers not running on Chrome for Android
> ### Describe the bug  I find it very strange that Chrome for Android, which has the same support for SAB's as Firefox, doesn't run WebContainers. Firefox for Android does work, but it's performance on Android 13 is way worse than Chrome.  I used to get lots of work done on my

**Verdict:** matches the reason category — Chrome-Android browser detection


## StackBlitz xterm cursor in Firefox 105 — UI bug (1 issues; sampling 5)

### #843 [closed] Terminal "xterm-cursor-layer" Broken In Firefox 105.0.3
> ### Describe the bug  The terminal has some overlay effect obscuring the output in firefox.  If you copy paste from the terminal the text is readable.    ### Link to the blitz that caused the error  https://stackblitz.com/edit/sveltejs-kit-template-default-dcvphm?file=src%2Frou

**Verdict:** matches the reason category — StackBlitz xterm cursor in Firefox 105 — UI bug


## StackBlitz Create+Push UI (1 issues; sampling 5)

### #845 [closed] Closing the Create & Push Branch text box results in a push to main
> ### Describe the bug  Canceling a *Create & Push Branch* operation results in a push to the `main` branch.  ### Link to the blitz that caused the error  https://stackblitz.com/~/github.com/ngworker/lumberjack-next  ### Steps to reproduce  1. I click *Create & Push Branc

**Verdict:** matches the reason category — StackBlitz Create+Push UI


## CodeFlow specific (1 issues; sampling 5)

### #876 [closed] [CodeFlow]: Regression, git clone no longer works reliably
> ### Describe the bug  Running git clone stopped working in CodeFlow.  ### Link to the blitz that caused the error  https://stackblitz.com/~/github.com/FossPrime/codeflow-test  ### Steps to reproduce  1. Run `git clone` with an https+git url. Examples of commands that st

**Verdict:** matches the reason category — CodeFlow specific


## better-sqlite3 native; package-specific (1 issues; sampling 5)

### #877 [open] SQLite didn't accept `returning`
> ### Describe the bug  The in memory sqlite isn't working, didn't accept `returning` syntax.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/mikro-orm-esm-repro?file=package.json  ### Steps to reproduce  1. Wait to finish the boot up and check the failed 

**Verdict:** matches the reason category — better-sqlite3 native; package-specific


## StackBlitz commit --amend UI (1 issues; sampling 5)

### #920 [open] Running git commit --amend -s hangs the command line
> ### Describe the bug  Any advanced git commands like amending will cause Git to enter a infinite loop state since it cannot invoke the editor. In Codespaces, this automatically opens a new tab in VSCode.  ### Link to the blitz that caused the error  https://stackblitz.com/~/githu

**Verdict:** matches the reason category — StackBlitz commit --amend UI


## CodeFlow PR commit UI (1 issues; sampling 5)

### #933 [open] committing with codeflow (`pr.new`) doesn't use the noreply email
> I was trying to submit a PR to a repo. I made my changes and committed them, but when pushing to a branch, I got this error: ``` To [redacted-repo-url].git  ! [remote rejected] mayank99/patch-19647 -> mayank99/patch-19647 (push declined due to email privacy restrictions) erro

**Verdict:** matches the reason category — CodeFlow PR commit UI


## StackBlitz UI (1 issues; sampling 5)

### #953 [closed] It might be confusing to users that they need to click the save button before their code will actually work in the termi
> ### Describe the bug  The directions in index.js say to just "// run `node index.js` in the terminal"  Maybe it should say "// press save button and then do run `node index.js` in the terminal"  Because my code would not run until i pressed the save button in the upper left

**Verdict:** matches the reason category — StackBlitz UI


## Editor squigglies (IntelliSense) (1 issues; sampling 5)

### #955 [closed] Qwik starter: squigglies appear after an edit
> ### Describe the bug  As soon as I edit and save a file (in this case, `index.tsx`), the editor gets flooded with the red squigglies typically signifying a syntax error.  <img width="1439" alt="Screen Shot 2023-01-31 at 10 59 51 PM" src="https://user-images.githubusercontent.com

**Verdict:** matches the reason category — Editor squigglies (IntelliSense)


## StackBlitz auth/billing (1 issues; sampling 5)

### #1028 [open] Stackblitz reports 401 when trying to submit code to repo
> ### Describe the bug  I have a code editor open in browser, that I have worked on the last day. After putting the computer to sleep for the night, I have turned it on in the next morning and wanted to commit my changes to the repo and it seems that I get 401 that I'm unauthorized

**Verdict:** matches the reason category — StackBlitz auth/billing


## Origin trial for SAB — browser-side (1 issues; sampling 5)

### #1088 [closed] Support 3P SharedArrayBuffer Origin Trial
> **Is your feature request related to a problem? Please describe:** I am trying to load a webcontainer inside an iframe of a non-coep site. We think our [playground]() built with webcontainers could be an essential part of the Builder.io onboarding, but currently cannot use it be

**Verdict:** matches the reason category — Origin trial for SAB — browser-side


## Editor-side git UI flow; we use isomorphic-git (1 issues; sampling 5)

### #1090 [open] git checkout .
> ### Describe the bug  `git checkout .` throws an error.  ### Link to the blitz that caused the error  https://stackblitz.com/~/github.com/michaelrkn/www.startmybusiness.us  ### Steps to reproduce  ``` ~/michaelrkn/www.startmybusiness.us master ❯ git checkout . EISDIR: illegal 

**Verdict:** matches the reason category — Editor-side git UI flow; we use isomorphic-git


## Generic project import — depends on user repo (1 issues; sampling 5)

### #1108 [closed] do not work any repo
> ### Describe the bug  ![image](https://github.com/stackblitz/webcontainer-core/assets/69644275/c13e7a08-8678-472a-a4e6-05975d64a56d)   ### Link to the blitz that caused the error  https://stackblitz.com/github/OlegBozhesku/resume?file=index.js  ### Steps to reproduce  ![image](h

**Verdict:** matches the reason category — Generic project import — depends on user repo


## StackBlitz .env commit dialog (1 issues; sampling 5)

### #1185 [closed] I'm continually prompted to commit the .env file
> ### Describe the bug  This message appears:  <img width="218" alt="Screenshot 2023-09-19 at 11 26 13" src="https://github.com/stackblitz/webcontainer-core/assets/46879/7ba8161b-3065-4127-a20f-b57b88b45ce5">  Which prompts me to add the `.env` file. But trying to commit this f

**Verdict:** matches the reason category — StackBlitz .env commit dialog


## Origin trial — browser-side (1 issues; sampling 5)

### #1245 [closed] Why do I need crossOriginIsolated to be true if I have SharedArrayBuffer via an origin trial?
> ### Describe the bug  I desire to use WebContainers in my app for Chrome users. I have signed up for [Trial for SharedArrayBuffers in non-isolated pages on Desktop platforms](https://developer.chrome.com/origintrials/#/view_trial/303992974847508481) which is an origin trial that 

**Verdict:** matches the reason category — Origin trial — browser-side


## StackBlitz user-privacy push policy (1 issues; sampling 5)

### #1277 [closed] [major, blocking] push declined due to user privacy reasons
> repro: - configure GH settings such that on https://github.com/settings/emails under your primary email it says something like this   ```   Not visible in emails      This email will not be used as the 'from' address for web-based Git operations, e.g., edits and merges. We w

**Verdict:** matches the reason category — StackBlitz user-privacy push policy


## StackBlitz-side server crash (1 issues; sampling 5)

### #1372 [open] StackBlitz server crashed
> ### Describe the bug  loading failed  ### Link to the blitz that caused the error  https://stackblitz.com/~/github.com/kalosfide/select-form-control  ### Steps to reproduce  load  ### Expected behavior  project start  ### Parity with Local  - [X] I have [run the project in my loc

**Verdict:** matches the reason category — StackBlitz-side server crash


## Editor TS lib config (1 issues; sampling 5)

### #1452 [open] types are broken in editor with `type: module`
> ### Describe the bug  Install `vuepress` with pnpm  ### Link to the blitz that caused the error  https://stackblitz.com/edit/vuepress-theme-hope?file=package.json,docs%2F.vuepress%2Fconfig.ts  ### Steps to reproduce  See the editor:  ![image](https://github.com/stackb

**Verdict:** matches the reason category — Editor TS lib config


## jsh-specific (StackBlitz uses `jsh`); we use rust shell (1 issues; sampling 5)

### #1519 [open] `jsh: spawn ... ENOENT` Running NPM Binary
> ### Describe the bug  Attempting to run an NPM installed package binary results in `jsh: spawn email ENOENT`. Initially I used `pnpm` to install things. Locally and in CI systems, pnpm will create a `node_modules/.bin/email` file that looks like this:  ```sh #!/bin/sh basedir

**Verdict:** matches the reason category — jsh-specific (StackBlitz uses `jsh`); we use rust shell


## Safari terminal display — editor UI (1 issues; sampling 5)

### #1556 [open] terminal display distorted in safari
> ### Describe the bug  cant read terminal text  ### Link to the blitz that caused the error  https://stackblitz.com/edit/bolt-vitepress-qv5eky?file=.gitignore  ### Steps to reproduce  using bolt.new, stackblitz and safari 18.1  ### Expected behavior  readable disply of terminal te

**Verdict:** matches the reason category — Safari terminal display — editor UI


## Angular generator UI (1 issues; sampling 5)

### #1735 [open] Angular generator menu is missing
> ### Describe the bug  The Angular generator menu is missing with Angular 19 projects.  ### Link to the blitz that caused the error  https://stackblitz.com/edit/stackblitz-starters-nfvk1yan?description=An%20angular-cli%20project%20based%20on%20@angular/animations,%20@angular/commo

**Verdict:** matches the reason category — Angular generator UI


## Generic / no detail (1 issues; sampling 5)

### #1737 [open] Gamechase
> ### Describe the bug  im not sure what the bug is just give me a network error  ### Link to the blitz that caused the error  https://stackblitz.com/edit/sb1-dkfrmvv7?file=.env  ### Steps to reproduce  1.go to  ### Expected behavior  not sure what's going on  ### Parity with Local

**Verdict:** matches the reason category — Generic / no detail


## StackBlitz git UI (1 issues; sampling 5)

### #1761 [open] Git status does not show anything
> ### Describe the bug  When I run `git status` in the terminal, the terminal just hangs. I cannot run any git related commands in the terminal at all. Normal commands work just fine though. I have been having this issue since yesterday. Before that everything was working just fine

**Verdict:** matches the reason category — StackBlitz git UI


## StackBlitz private NPM auth (1 issues; sampling 5)

### #1767 [open] Cannot Install Private NPM Packages in WebContainer - 404 Errors Despite Valid Authentication
> ### Describe the bug  ## Description  When attempting to install private NPM packages within a WebContainer environment, I'm consistently receiving 404 errors, despite the package being available and functioning correctly in conventional project setups outside the container.  ## 

**Verdict:** matches the reason category — StackBlitz private NPM auth


## StackBlitz GitHub repo creation flow (1 issues; sampling 5)

### #1815 [open] Creating a repository from stackblitz in github results in Error: failed to fetch
> ### Describe the bug  Hi StackBlitz Team,  I'm experiencing a persistent issue when trying to export a project from StackBlitz to GitHub.  Problem Summary: When I click "Create a repository" or try to export to GitHub, I consistently get the error:  "failed to fetch"  Although a 

**Verdict:** matches the reason category — StackBlitz GitHub repo creation flow


## blitz.js is StackBlitz-specific runtime detection (1 issues; sampling 5)

### #1880 [open] NodeJS WebSocket program is killed by `blitz.js` file.
> ### Describe the bug  If I use WebSocket communication in NodeJS application, it directly kills the NodeJS program.  ### Link to the blitz that caused the error  https://stackblitz.com/~/github.com/samchon/tgrid.example.websocket  https://stackblitz.com/~/github.com/wrtnlabs/auto

**Verdict:** matches the reason category — blitz.js is StackBlitz-specific runtime detection


## jsh shell binary — we use rust (1 issues; sampling 5)

### #2015 [closed] Cannot find module '/bin/jsh'
> ### Describe the bug  Error: Cannot find module '/bin/jsh'     at Module._resolveFilename (node:internal/modules/cjs/loader:148:14795)     at Module._load (node:internal/modules/cjs/loader:148:12287)     at Module.executeUserEntryPoint (node:internal/modules/run_main:168:2012)   

**Verdict:** matches the reason category — jsh shell binary — we use rust


## Comment-only follow-up (1 issues; sampling 5)

### #2034 [closed] > > @pzmosquito can you please share your full config?
> > > @pzmosquito can you please share your full config? > > I've managed to get this to _not_ reload. The WS never connects, but at least it doesn't reload and I can use non-built/non-minified JS/TS(x) files. > > ```js > > server: { > >     // host: '0.0.0.0', > >     // http

**Verdict:** matches the reason category — Comment-only follow-up

