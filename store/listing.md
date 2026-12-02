# Chrome Web Store listing

**Name**: PLLint
**Summary (132 characters max)**: Real-time PL/SQL checks in the Oracle APEX code editor: Oracle errors, 26 rules, quick fixes, column completion.

**Description**
PLLint checks the PL/SQL and SQL in the Oracle APEX builder as you type. Your code is parsed (never executed) by your own server; the other
rules run in the browser. Underlines, one-click quick fixes, type and column checks, completion of tables and columns, and the "Apply Changes" /
"Run" buttons are blocked while a red error remains (Shift+click to force). Needs a one-time SQL script on your own database (`sql/install.sql`).
Nothing is sent to the author or to a third party. Not affiliated with Oracle.

**Single purpose**: check the code typed in the Oracle APEX code editor.

**Permission justifications**
- `storage`: keeps the key, the server address and the settings on this browser.
- `scripting`: injects the checker into the APEX page of the site the user connected.
- `activeTab`: reads the address of the APEX page the user clicked on, to deduce the server address.
- Optional host access (`https://*/*`, localhost): requested at connection time for the user's own APEX site only, to inject the checker and call the user's own server.
- Remote code: none.

**Privacy policy URL**: https://raw.githubusercontent.com/koustapp/pllint/main/PRIVACY.md
**Screenshots**: 1280x800, to take on a real APEX (an error underlined, the lightbulb, the column list).
