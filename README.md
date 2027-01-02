# Monkey

## GitHub Copy Gist

[Install GitHub Copy Gist in Violentmonkey](https://raw.githubusercontent.com/reallaborious/monkey/main/github-copy-gist.user.js). If you installed an earlier copy from a Gist, disable or remove it after installing from this link so only one copy runs. Future updates use the public repository URL.

Each `.user.js` file in file lists, file views, and diffs gets **Copy** and **Open** buttons. Both use one installation URL, and the label next to them names it:

| Label | URL |
| --- | --- |
| Gist | The file's raw URL in the configured Gist |
| raw | The raw GitHub URL for that branch and path, used when no Gist is configured or the Gist returns HTTP 404 for the file |
| raw @commit | The same, on a commit permalink. It never receives updates |
| lookup failed | No URL. Click either button to check the Gist again |
| no raw URL | No URL. The page does not identify a branch and path (commit and compare diffs) and there is no Gist file |

To set a repository's Gist, open the repository, select **Set repository gist URL** in the Violentmonkey menu, and paste the Gist page URL. Submit an empty value to clear it. On Gist pages, every file gets **Copy**; `.user.js` files also get **Open**.

The script sends one cookie-less `HEAD` request to `gist.githubusercontent.com` per file and page visit. Gist URLs are stored in the script's local settings.

Limits: a Gist has no folders, so files with the same name in different folders map to the same Gist file. Raw URLs of private repositories and of files deleted by a pull request do not install.
