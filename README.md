# @phis/site-cli

`phis-site` is the command line of a PhiS Site on the host that builds and runs it. It creates the Site's
files, installs and builds releases, switches the Site's instances between them, and lets a member or an agent
work on the Site's content with a member token.

The operator's command line, `phis`, stays on the Core host: installation, database, Add-ons, Sites and their
keys. `phis-site` has no database and no operator token. What it needs of Core it asks over Core's routes with
the Site's own key.

```sh
npm install -g @phis/site-cli        # once per Site host, as root
sudo -u <site account> phis-site --help
```

`phis-site` does not run as root: it works in a directory the Site's account can write.

- [docs/CLI.md](docs/CLI.md): every command.
- [docs/DEVELOPING.md](docs/DEVELOPING.md): how the package is built and tested.

A Site carries its own exact copy of this package as a devDependency, so the tool and `@phis/ui` move
together; the host's copy hands over to it. Both must share Major.Minor with Core.

License: Apache-2.0.
