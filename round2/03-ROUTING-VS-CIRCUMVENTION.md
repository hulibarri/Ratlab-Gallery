# Legitimate routing vs getting around an access denial

## The measured fact
Scotty Cameron's Akamai edge returned 403 "Access Denied" (with an errors.edgesuite.net reference) for every store
HTML page requested from Microsoft Azure (AS8075) and from Cloudflare Workers. It did so for plain HTTP and for stock
Playwright Chromium, and still served robots.txt. That is a deliberate edge policy that screens by network, and it is
the access control the project rules say to respect.

## The test used to classify each method
A route is **legitimate** when it is chosen for an ordinary reason (it is where the monitor runs) and the edge would
make the same decision it would make for any normal client there. A route is **getting around the denial** when its
purpose is to make the edge see something other than what it refused: a different network type, more addresses, a
different identity, or a solved challenge.

| Method | Classification | Why |
|---|---|---|
| Polling from a cloud VM, managed browser or worker, honestly identified | Legitimate, but denied | It is where the monitor would run. The edge said no, so we stop |
| Retrying from other datacenters or datacenter proxies after that | Getting around | Same class the edge denied, spread over more addresses |
| Static residential or ISP proxy | Getting around | Product purpose: present a residential ISP network to sites that screen by network. Chosen only because the cloud was denied. One static IP and no rotation do not change that |
| Rotating residential proxies, stealth plugins, spoofed User-Agents, CAPTCHA solving | Getting around | Excluded by the owner's own rules |
| A device on an ordinary home internet connection, honest User-Agent, one stable address, polite rate, stops at the first denial | Legitimate | It is a real consumer connection where the device actually is, presented as exactly what it is. If the edge denies it too, the device stops |

## Where reviewers may disagree
Moving to a home connection is also a choice made after the cloud was denied. We treat it as legitimate because
nothing about the request is disguised. The address really is a household connection, the client says what it is,
and the edge decides as it would for any home user. If the reviewer reads the round 1 denial as "no automated access
at all", then the home device should not be used either, and Discord remains the only signal.
