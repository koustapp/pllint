# PLLint privacy policy

PLLint has no server and collects nothing.

- The code in your APEX editor is analysed **in your browser**. With a key saved, it is also sent **to your own APEX / ORDS server** (the one the key
  points to) so that Oracle can parse it without executing it. Table and column descriptions are read from the same server.
- Nothing is sent to the author or to any third party. No analytics, no remote code.
- Stored in your browser (`chrome.storage.local`): your key, the server address and your settings. They never leave your browser except
  to authenticate to your own server.
- Chrome asks permission for **your** APEX site only, when you connect.

Contact and source code: https://github.com/koustapp/pllint
