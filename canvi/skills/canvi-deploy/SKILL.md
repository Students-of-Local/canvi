---
name: canvi-deploy
description: Sets up Canvi, a self-hosted canvas for a Tailscale tailnet, or updates and repairs an existing setup. Use when asked to install, deploy, host, set up, update, move or uninstall Canvi, to add a machine or an agent harness to it, or when the `canvi` command is missing or `canvi doctor` reports a problem. To publish or edit something on a canvas that already works, use the `canvi` skill instead.
---

# Deploying Canvi

Canvi is one program. One machine on the tailnet hosts it; every other machine
has the same program as a command that talks to the host. There are no
accounts, passwords or keys: a person's Tailscale login is their identity.

`install.sh` does the whole setup for one machine and is safe to run again.

## What must be true first

Check these before you install, and tell the person plainly if one is not:

- Every machine is on the same tailnet: `tailscale status` lists them.
- **MagicDNS** and **HTTPS certificates** are on for the tailnet. Only an admin
  can turn them on, at https://login.tailscale.com/admin/dns. Without them the
  host has no name to serve under and `install.sh server` stops and says so.
- The host is Linux with systemd and stays on. Any other machine
  may be Linux (x86-64 or arm64) or an Apple-silicon Mac.

Use a checkout of `Students-of-Local/canvi`. Downloading a release requires
an already authenticated GitHub CLI with read access to this private repository.
For source builds, stage the compiled program as `~/.local/bin/canvi.new`
as described in the repository README. Run the commands from the checkout.

## 1. The host

On the machine that will host the canvas:

    ./install.sh server

It installs the command, runs `canvi serve` as a user service listening on
loopback, puts it behind `tailscale serve` on port 8443, and ends by printing
the address, `https://HOST.TAILNET.ts.net:8443`. Set `CANVI_PORT` before the
command to use another port. If user services stop when the person logs out,
run `loginctl enable-linger` for that user.

## 2. Every other machine

On each machine where a person or an agent will use the canvas, with the
address the host printed:

    ./install.sh https://HOST.TAILNET.ts.net:8443

This installs the command, both skills in every agent harness it finds, and a
short rule in each harness's instructions file saying that Canvi is the canvas.
Where the `t3` command exists it also runs `canvi node`, which delivers
"Send to agent" comments to T3 threads on that machine. Run it on the host too
if agents work there; `server` already did everything this does.

## 3. Check it

    canvi doctor

Every line should start with `ok` (or `--`, which is a remark). Then publish something and open the link:

    echo '<title>Hello</title><h1>It works</h1>' > /tmp/hello.html && canvi publish /tmp/hello.html

A harness started before the install does not have the skill or the rule yet;
it picks them up in its next session.

## Later

- **Update:** run `install.sh` again with no argument on each machine. It keeps
  the role and address the machine has. The host first.
- **Several machines at once:** clone the repository and use `deploy.sh`. It
  builds from the checkout and installs over SSH on the machines listed in
  `~/.config/canvi/fleet`; the top of `deploy.sh` shows the format.
- **Data** is one folder on the host, `~/.local/share/canvi`. Copying it is a
  backup; moving it and running `install.sh server` on another machine moves
  the canvas, under that machine's address.
- **Remove:** `systemctl --user disable --now canvi canvi-node`,
  `tailscale serve --https=8443 off` on the host, then delete
  `~/.local/bin/canvi`, `~/.config/canvi`, the `canvi` and `canvi-deploy`
  skill folders, and the block between `<!-- canvi:begin -->` and
  `<!-- canvi:end -->` in the instructions files.

## When something is wrong

| What you see | Do |
|---|---|
| `FAIL server reachable` | On the host: `systemctl --user status canvi` and `tailscale serve status`. On this machine: `tailscale status`, and check `~/.config/canvi/url` holds the host's address. |
| `FAIL identity` | The request did not come through Tailscale. Use the `https://…ts.net` address, never `127.0.0.1` or a LAN address. |
| `FAIL server's own address` | The host was started under another address than the one this machine uses. Run `install.sh` with the address the host printed. |
| `FAIL t3 command` | Fine unless comments should reach T3 threads; then install T3 and run `install.sh` again. |
| a certificate error in the browser | HTTPS certificates are off for the tailnet, or the first certificate is still being issued; wait a minute and reload. |

## Rules

- **Tailnet only.** Use `tailscale serve`. Never `tailscale funnel`, and never
  make `canvi serve` listen on anything but loopback: it trusts the identity
  header Tailscale adds, so a request that did not come through Tailscale could
  claim to be anyone.
- **The address and the logins are private.** A tailnet address names the
  person's network and a login is their email. Do not put either in a commit, a
  public issue, a pull request, a screenshot or a page shared outside the
  tailnet. Write `HOST.TAILNET.ts.net` in anything others will read.
- **Ask before you remove.** Uninstalling and deleting `~/.local/share/canvi`
  destroy what people published. Confirm first, and offer a copy of the folder.
