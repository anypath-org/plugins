// Writes rdap.json, the RDAP server of each top-level domain, from the list
// of IANA. Run now and then, before a release: node rdap.mjs
import { writeFileSync } from "node:fs";

const { services } = await (await fetch("https://data.iana.org/rdap/dns.json")).json();
const servers = {};
for (const [names, urls] of services) {
  const url = urls.find((u) => u.startsWith("https://"));
  if (url) (servers[url] ??= []).push(...names);
}
// Not on the list. Each was checked with a domain that is taken and one that
// is not: this server answers 404 for domains of others, too (co, la, ch).
(servers["https://rdap.identitydigital.services/rdap/"] ??= []).push(..."io me sh ac".split(" "));
for (const names of Object.values(servers)) names.sort();
writeFileSync(new URL("rdap.json", import.meta.url), JSON.stringify(servers, Object.keys(servers).sort()) + "\n");
console.log(Object.values(servers).flat().length, "个后缀");
