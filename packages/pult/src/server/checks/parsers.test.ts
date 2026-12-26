import { describe, expect, it } from "vitest";
import { isRuZone, parseRdapExpiration, parseWhoisPaidTill } from "./parsers.js";

// Записанные ответы: whois.tcinet.ru:43 и RDAP Verisign (smurov.com).
const TASKLESS_WHOIS = "% TCI Whois Service. Terms of use:\n% https://tcinet.ru/documents/whois_ru_rf.pdf (in Russian)\n% https://tcinet.ru/documents/whois_su.pdf (in Russian)\n\ndomain:        TASKLESS.RU\nnserver:       ns1.rsnx.ru.\nnserver:       ns2.rsnx.ru.\nstate:         REGISTERED, DELEGATED, VERIFIED\nperson:        Private Person\nregistrar:     RU-CENTER-RU\nadmin-contact: https://www.nic.ru/whois\ncreated:       2026-05-21T19:46:15Z\npaid-till:     2027-05-21T19:46:15Z\nfree-date:     2027-06-21\nsource:        TCI\n\nLast updated on 2026-12-25T22:53:01Z\n\n";

const ANSAMBLIST_WHOIS = "% TCI Whois Service. Terms of use:\n% https://tcinet.ru/documents/whois_ru_rf.pdf (in Russian)\n% https://tcinet.ru/documents/whois_su.pdf (in Russian)\n\ndomain:        ANSAMBLIST.RU\nnserver:       ns1.reg.ru.\nnserver:       ns2.reg.ru.\nstate:         REGISTERED, DELEGATED, VERIFIED\nperson:        Private Person\nregistrar:     REGRU-RU\nadmin-contact: http://www.reg.ru/whois/admin_contact\ncreated:       2025-05-13T13:27:55Z\npaid-till:     2027-05-13T13:27:55Z\nfree-date:     2027-06-13\nsource:        TCI\n\nLast updated on 2026-12-25T22:53:01Z\n\n";

const NIC_SU_WHOIS = "% TCI Whois Service. Terms of use:\n% https://tcinet.ru/documents/whois_ru_rf.pdf (in Russian)\n% https://tcinet.ru/documents/whois_su.pdf (in Russian)\n\ndomain:        NIC.SU\nnserver:       ns3-fwl2.nic.ru.\nnserver:       ns4-fwl2.nic.ru.\nnserver:       ns8-fwl2.nic.ru.\nstate:         REGISTERED, DELEGATED, VERIFIED\norg:           \nregistrar:     RUCENTER-SU\nadmin-contact: http://www.nic.ru/dns/service\ncreated:       2001-09-29T20:00:00Z\npaid-till:     2027-09-30T21:00:00Z\nfree-date:     2027-11-01\nsource:        TCI\n\nLast updated on 2026-12-26T14:13:01Z\n\n";

const SMUROV_RDAP = "{\"objectClassName\":\"domain\",\"handle\":\"1352740472_DOMAIN_COM-VRSN\",\"ldhName\":\"SMUROV.COM\",\"links\":[{\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"self\",\"href\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"type\":\"application\\/rdap+json\"},{\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"related\",\"href\":\"https:\\/\\/rdap.nic.ru\\/domain\\/SMUROV.COM\",\"type\":\"application\\/rdap+json\"}],\"status\":[\"client transfer prohibited\"],\"entities\":[{\"objectClassName\":\"entity\",\"handle\":\"463\",\"roles\":[\"registrar\"],\"links\":[{\"href\":\"http:\\/\\/nic.ru\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.nic.ru\\/\",\"rel\":\"about\"}],\"publicIds\":[{\"type\":\"IANA Registrar ID\",\"identifier\":\"463\"}],\"vcardArray\":[\"vcard\",[[\"version\",{},\"text\",\"4.0\"],[\"fn\",{},\"text\",\"Regional Network Information Center, JSC dba RU-CENTER\"]]],\"entities\":[{\"objectClassName\":\"entity\",\"roles\":[\"abuse\"],\"vcardArray\":[\"vcard\",[[\"version\",{},\"text\",\"4.0\"],[\"fn\",{},\"text\",\"\"],[\"tel\",{\"type\":\"voice\"},\"uri\",\"tel:+74950091333\"],[\"email\",{},\"text\",\"tld-abuse@nic.ru\"]]]}]}],\"events\":[{\"eventAction\":\"registration\",\"eventDate\":\"2007-12-11T09:09:42Z\"},{\"eventAction\":\"expiration\",\"eventDate\":\"2027-12-11T09:09:42Z\"},{\"eventAction\":\"last changed\",\"eventDate\":\"2026-12-07T18:17:16Z\"},{\"eventAction\":\"last update of RDAP database\",\"eventDate\":\"2026-12-25T22:54:10Z\"}],\"secureDNS\":{\"delegationSigned\":false},\"nameservers\":[{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS1.TIMEWEB.RU\"},{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS2.TIMEWEB.RU\"},{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS3.TIMEWEB.ORG\"},{\"objectClassName\":\"nameserver\",\"ldhName\":\"NS4.TIMEWEB.ORG\"}],\"rdapConformance\":[\"rdap_level_0\",\"icann_rdap_technical_implementation_guide_1\",\"icann_rdap_response_profile_1\"],\"notices\":[{\"title\":\"Terms of Service\",\"description\":[\"Service subject to Terms of Use.\"],\"links\":[{\"href\":\"https:\\/\\/www.verisign.com\\/domain-names\\/registration-data-access-protocol\\/terms-service\\/index.xhtml\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"terms-of-service\"}]},{\"title\":\"Status Codes\",\"description\":[\"For more information on domain status codes, please visit https:\\/\\/icann.org\\/epp\"],\"links\":[{\"href\":\"https:\\/\\/icann.org\\/epp\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"glossary\"}]},{\"title\":\"RDDS Inaccuracy Complaint Form\",\"description\":[\"URL of the ICANN RDDS Inaccuracy Complaint Form: https:\\/\\/icann.org\\/wicf\"],\"links\":[{\"href\":\"https:\\/\\/icann.org\\/wicf\",\"type\":\"text\\/html\",\"value\":\"https:\\/\\/rdap.verisign.com\\/com\\/v1\\/domain\\/smurov.com\",\"rel\":\"help\"}]}]}";

describe("checks/parsers: записанные ответы whois и RDAP", () => {
  it("whois .ru: taskless.ru — 21.05.2027, ansamblist.ru — 13.05.2027", () => {
    expect(parseWhoisPaidTill(TASKLESS_WHOIS)).toBe("2027-05-21");
    expect(parseWhoisPaidTill(ANSAMBLIST_WHOIS)).toBe("2027-05-13");
  });

  it("whois .su: nic.su — 30.09.2027 (формат TCI тот же, что у .ru)", () => {
    expect(parseWhoisPaidTill(NIC_SU_WHOIS)).toBe("2027-09-30");
  });

  it("RDAP smurov.com — 11.12.2027 (из текста и разобранного JSON)", () => {
    expect(parseRdapExpiration(SMUROV_RDAP)).toBe("2027-12-11");
    expect(parseRdapExpiration(JSON.parse(SMUROV_RDAP) as unknown)).toBe("2027-12-11");
  });

  it("мусор, пустой ответ и несуществующая дата — null без исключения", () => {
    for (const bad of [
      "",
      "garbage",
      "paid-till: не-дата",
      "paid-till: 2027-02-30T00:00:00Z",
      "paid-till: 2027-13-40T00:00:00Z",
      "%%% TCI\ndomain: TASKLESS.RU\n",
    ]) {
      expect(parseWhoisPaidTill(bad), JSON.stringify(bad)).toBeNull();
    }
    const badRdap: unknown[] = [
      "garbage",
      "{broken",
      null,
      42,
      [],
      {},
      { events: "нет" },
      { events: [{ eventAction: "expiration", eventDate: "2027-13-40" }] },
      { events: [{ eventAction: "registration", eventDate: "2020-01-01T00:00:00Z" }] },
    ];
    for (const bad of badRdap) {
      expect(parseRdapExpiration(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("зона: .ru, .su и .рф (в т.ч. punycode) — whois, .com — RDAP", () => {
    expect(isRuZone("taskless.ru")).toBe(true);
    expect(isRuZone("TASKLESS.RU")).toBe(true);
    expect(isRuZone("example.su")).toBe(true);
    expect(isRuZone("EXAMPLE.SU")).toBe(true);
    expect(isRuZone("пример.рф")).toBe(true);
    expect(isRuZone("xn--e1afmkfd.xn--p1ai")).toBe(true);
    expect(isRuZone("smurov.com")).toBe(false);
  });
});
