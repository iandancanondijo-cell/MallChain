/**
 * Public documents are data, not page-local prose. Registration, acceptance
 * gates and the public site all render these exact records so the text a user
 * accepts cannot silently drift from the text they can read later.
 */
export type PublicDocumentLink = {
  label: string;
  href: string;
  detail?: string;
};

export type PublicDocumentBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered?: boolean; items: string[] }
  | { type: 'callout'; tone: 'info' | 'warning'; title: string; text: string }
  | { type: 'links'; items: PublicDocumentLink[] }
  | { type: 'table'; columns: string[]; rows: string[][] };

export interface PublicDocumentSection {
  id: string;
  title: string;
  blocks: PublicDocumentBlock[];
}

export interface PublicDocument {
  id: 'terms' | 'privacy' | 'tokenomics' | 'docs' | 'security-audit';
  title: string;
  navTitle: string;
  summary: string;
  version: string;
  updatedAt: string;
  sections: PublicDocumentSection[];
}

const paragraph = (text: string): PublicDocumentBlock => ({ type: 'paragraph', text });
const list = (items: string[], ordered = false): PublicDocumentBlock => ({ type: 'list', ordered, items });

export const TERMS_DOCUMENT: PublicDocument = {
  id: 'terms',
  title: 'Terms of Service',
  navTitle: 'Terms',
  summary:
    'The rules for using Mallchain accounts, wallets, the marketplace and blockchain services. Read this together with the Privacy Policy and the disclosures on each transaction screen.',
  version: '1.0',
  updatedAt: '2026-11-28',
  sections: [
    {
      id: 'acceptance',
      title: '1. Acceptance and scope',
      blocks: [
        paragraph(
          'These terms apply when you visit Mallchain, create an account, connect a local wallet, publish a listing, buy or sell through the marketplace, use Mallpoints, or interact with services that connect to the Mallchain network. By using those services, you agree to these terms. If you do not agree, do not use them.'
        ),
        paragraph(
          'A feature may have additional rules shown at the point of use. Those rules supplement these terms. Product descriptions, status labels and guides explain current functionality; they do not expand the rights or guarantees stated here.'
        ),
      ],
    },
    {
      id: 'eligibility',
      title: '2. Eligibility and account access',
      blocks: [
        paragraph(
          'You must be at least 18 years old and legally able to enter into this agreement. You are responsible for complying with the laws that apply to you, including sanctions, tax, consumer-protection and digital-asset laws. Features may be unavailable in a restricted location or until required identity checks are complete.'
        ),
        paragraph(
          'Keep your account credentials confidential. You are responsible for activity performed through your account and for keeping your email address, recovery details and two-factor authentication up to date. Tell support promptly if you suspect unauthorised access.'
        ),
      ],
    },
    {
      id: 'wallet',
      title: '3. Your wallet and recovery phrase',
      blocks: [
        paragraph(
          'The Mallchain wallet creates or imports a recovery phrase on your device. The phrase controls the blockchain address. Mallchain does not hold that phrase and cannot reset it, recover funds from it, or reverse a transaction signed with it.'
        ),
        {
          type: 'callout',
          tone: 'warning',
          title: 'Treat a recovery phrase like a master key',
          text: 'Never send it to support, a seller, a reviewer or anyone claiming to help recover your wallet. Disconnecting a wallet removes its local keys from that browser; it does not erase the on-chain address or restore a lost phrase.',
        },
        paragraph(
          'You are responsible for device security, backups and access to your wallet. Clearing browser storage, losing the device, or uninstalling the app may make an unbacked-up wallet inaccessible. Encrypted local storage reduces exposure but cannot protect against malware or a compromised device.'
        ),
      ],
    },
    {
      id: 'blockchain',
      title: '4. Blockchain transactions and network costs',
      blocks: [
        paragraph(
          'Blockchain transactions are signed by your wallet and recorded on a distributed network. Confirmation, finality and availability depend on that network. A transaction hash does not by itself prove successful execution; check its result and the resulting balances or order state.'
        ),
        paragraph(
          'Network transactions can require the native gas asset, shown as MALL in the marketplace. Gas, payment-provider charges, exchange-rate movements and other displayed costs may apply. Mallchain does not promise fee-free transactions or a fixed gas price.'
        ),
        paragraph(
          'Do not send assets to an address or network you have not verified. Mistaken transfers, incompatible addresses and transactions sent to smart contracts or unsupported networks may be irreversible.'
        ),
      ],
    },
    {
      id: 'marketplace',
      title: '5. Marketplace listings and escrow',
      blocks: [
        paragraph(
          'The public catalog is off-chain discovery information supplied by sellers. Listing a product does not make Mallchain the seller, verify the product, or guarantee delivery. Buyers should review the item description, seller and shop information, total price, delivery terms and dispute window before ordering.'
        ),
        paragraph(
          'Marketplace checkout creates a separate on-chain escrow for each seller. Current escrow uses MALL, the native stake denomination with six decimals; it does not use MLCNS or MLPTS. Listing prices are token amounts, not Kenyan-shilling prices. Network gas is separate from the escrowed amount.'
        ),
        paragraph(
          'Buyer release and seller-approved refund are on-chain actions. The current storefront requests a seven-day delay before a disputed escrow can be released, but that duration is supplied by the client and is not a consensus-enforced filing deadline. Release is not automatic. The current marketplace module has no built-in evidence-submission or arbitration process, so keep your own order records and do not assume that opening a dispute decides the outcome. Refunds, returns, shipping, taxes and consumer rights depend on the order, the seller and applicable law.'
        ),
      ],
    },
    {
      id: 'assets',
      title: '6. MLCNS, MLPTS and financial risk',
      blocks: [
        paragraph(
          'MLCNS is a blockchain asset. MLPTS (Mallpoints) is a platform point balance used in the creator economy and has a configured platform peg; that peg is not a live market quote. MALL is the native asset used for marketplace escrow and gas. These assets are not interchangeable merely because their names or values appear on the same screen.'
        ),
        paragraph(
          'Digital assets can lose value, become illiquid or be unavailable. Issuance, conversion, redemption, pricing and reward rules can change as the protocol and services change. Nothing on Mallchain is a promise of profit, a guaranteed exchange rate, or investment advice. Use only value you can afford to lose.'
        ),
      ],
    },
    {
      id: 'payments',
      title: '7. Fiat deposits, withdrawals and payment providers',
      blocks: [
        paragraph(
          'Where M-Pesa or another payment method is offered, the transaction may depend on a third-party provider, your mobile-money account, available service configuration and successful chain settlement. A prompt sent to your phone is not proof of payment. Wait for the transaction state shown by the service rather than paying again without checking.'
        ),
        paragraph(
          'Deposits, withdrawals and conversions can be delayed, refused or placed under review for security, identity, liquidity or legal reasons. Provider charges and exchange rates may differ from the amount initially estimated. Do not send funds directly to an operator unless the official flow explicitly instructs you to do so.'
        ),
        paragraph(
          'A payment route present in source code is not proof that production settlement is operational. The Tokenomics & Value Flows page identifies the current production-credit limitation and the checks that apply to cash-out.'
        ),
      ],
    },
    {
      id: 'conduct',
      title: '8. Acceptable use',
      blocks: [
        list([
          'Do not use the service for fraud, money laundering, sanctions evasion, theft, harassment, impersonation or unlawful sale.',
          'Do not publish stolen assets, infringing material, malware, deceptive listings, private information without permission, or content that exploits or endangers others.',
          'Do not attack the network or services, bypass access controls, manipulate reviews or rewards, or interfere with other users.',
          'Do not use automated access in a way that evades rate limits, degrades service or circumvents verification.',
        ]),
        paragraph(
          'Mallchain may investigate suspected misuse, restrict affected features, preserve relevant records and report conduct to authorities where required. Enforcement decisions may depend on the evidence available and applicable law.'
        ),
      ],
    },
    {
      id: 'content',
      title: '9. Listings and other content you provide',
      blocks: [
        paragraph(
          'You retain rights in content you own. You grant Mallchain the permission needed to host, display, reproduce and distribute that content for operating and promoting the marketplace, subject to the privacy settings and laws that apply. Do not submit content you do not have the right to use.'
        ),
        paragraph(
          'You are responsible for product descriptions, images, shop details, delivery promises and the accuracy of information you publish. Report suspected infringement or misleading content through the appropriate support or DMCA process.'
        ),
      ],
    },
    {
      id: 'privacy',
      title: '10. Identity checks and privacy',
      blocks: [
        paragraph(
          'Account verification and certain transactions may require identity, address or other documents. The Privacy Policy explains what information is collected, why it is used, when it may be shared and how to make a request. Public wallet addresses, transaction details and other on-chain records are not private data that Mallchain can remove from the blockchain.'
        ),
      ],
    },
    {
      id: 'third-parties',
      title: '11. Third-party services',
      blocks: [
        paragraph(
          'Payment providers, infrastructure hosts, wallet software and external links may have their own terms and risks. Their availability does not mean Mallchain controls them or guarantees their performance. Review the terms that apply before connecting an external service or authorising a transaction.'
        ),
      ],
    },
    {
      id: 'availability',
      title: '12. Availability and changes',
      blocks: [
        paragraph(
          'Services may be paused for maintenance, security work, network upgrades, legal requirements or operational failures. Features shown as in development or unavailable should not be treated as live. Mallchain may change, suspend or remove features and will update relevant user-facing disclosures when the change affects use of the service.'
        ),
      ],
    },
    {
      id: 'liability',
      title: '13. Liability and your responsibilities',
      blocks: [
        paragraph(
          'To the extent permitted by law, Mallchain is not liable for losses caused by your lost credentials or recovery phrase, an unauthorised transaction you authorised, a mistaken address, market movements, third-party failures, unlawful content, or events outside reasonable control. Nothing in these terms excludes liability or consumer rights that cannot lawfully be excluded.'
        ),
        paragraph(
          'You are responsible for losses and claims arising from your misuse of the service or breach of these terms, to the extent permitted by law. Contact support before taking action if you believe a Mallchain service caused a loss.'
        ),
      ],
    },
    {
      id: 'ending',
      title: '14. Suspension, termination and questions',
      blocks: [
        paragraph(
          'You may stop using the service and disconnect a local wallet. Mallchain may suspend or terminate access for misuse, security concerns, verification failures or legal requirements. Ending account access does not cancel transactions already recorded on-chain or remove public blockchain records.'
        ),
        {
          type: 'links',
          items: [
            { label: 'Privacy Policy', href: '#/privacy', detail: 'How account, identity and transaction information is handled.' },
            { label: 'Help Center', href: '#/help', detail: 'Account support and troubleshooting; sign-in may be required.' },
            { label: 'DMCA Policy', href: '#/dmca', detail: 'Copyright notices and counter-notifications.' },
          ],
        },
      ],
    },
  ],
};

export const PRIVACY_DOCUMENT: PublicDocument = {
  id: 'privacy',
  title: 'Privacy Policy',
  navTitle: 'Privacy',
  summary:
    'What Mallchain collects, why it is needed, how it is protected and shared, and the choices and rights available to you.',
  version: '1.0',
  updatedAt: '2026-11-28',
  sections: [
    {
      id: 'scope',
      title: '1. Scope and responsibility',
      blocks: [
        paragraph(
          'This policy covers information processed for Mallchain accounts, the website and application, identity verification, marketplace activity, wallet linking, support and services connected to the Mallchain network. It does not replace the privacy terms of an independent wallet, mobile-money provider or external website.'
        ),
        paragraph(
          'Mallchain is responsible for deciding how covered information is used. Use the Help Center for privacy questions and requests. A request may need account verification before personal information can be disclosed or changed.'
        ),
      ],
    },
    {
      id: 'information',
      title: '2. Information we process',
      blocks: [
        list([
          'Account details such as your name, email address, password credentials, sign-in history and account preferences.',
          'Identity-verification information and documents submitted for KYC/AML checks, together with review status and related compliance records.',
          'Wallet addresses, transaction records, order and listing information, seller and shop details, and communications you send through the service.',
          'Technical information such as IP address, browser and device information, security events and service logs.',
          'Payment references and status information needed to reconcile supported deposits, withdrawals and conversions.',
          'Support requests, reports and other information you choose to provide.',
        ]),
        {
          type: 'callout',
          tone: 'info',
          title: 'Blockchain information is public',
          text: 'Wallet addresses, signed transactions and other records written to the blockchain can be visible to anyone and can persist even if an account is closed or local data is deleted.',
        },
      ],
    },
    {
      id: 'sources',
      title: '3. Where information comes from',
      blocks: [
        paragraph(
          'We receive information directly from you, from your use of the service, from the blockchain and from providers involved in a transaction. Verification information may come from you or an identity-screening provider. We may combine these sources where necessary to operate the account, investigate a problem and meet legal obligations.'
        ),
      ],
    },
    {
      id: 'purposes',
      title: '4. Why we use information',
      blocks: [
        list([
          'Create and secure your account, maintain sessions and prevent unauthorised access.',
          'Provide marketplace, wallet-linking, order, payment and support functions.',
          'Perform identity, sanctions, anti-money-laundering and fraud checks required for a feature or by law.',
          'Record and reconcile transactions, maintain security and audit trails, and provide support for reported issues.',
          'Communicate service changes, verification decisions and support responses.',
          'Comply with legal obligations and establish, exercise or defend legal claims.',
        ]),
        paragraph(
          'We do not use this information for advertising tracking. Where a use requires consent, the interface will ask for it. You may withdraw consent, although this does not affect processing already carried out or processing with another lawful basis.'
        ),
      ],
    },
    {
      id: 'storage',
      title: '5. Cookies and browser storage',
      blocks: [
        paragraph(
          'Essential session and CSRF cookies keep you signed in and protect requests. Browser local storage holds application preferences, session and wallet-setup information, compliance acknowledgements and the encrypted local wallet record described below. The current application does not use advertising or analytics tracking cookies.'
        ),
        paragraph(
          'You can clear site data in your browser, but doing so can sign you out, remove preferences and destroy the only local copy of an unbacked-up wallet. Use the wallet settings and backup process before clearing storage.'
        ),
      ],
    },
    {
      id: 'wallet-data',
      title: '6. Wallet secrets and account linking',
      blocks: [
        paragraph(
          'A wallet recovery phrase is created or imported on your device. The application encrypts locally stored wallet material using a secret derived from your setup and uses a verifier to check that secret. The server can receive a wallet address and a linking signature; it is not designed to receive your recovery phrase.'
        ),
        paragraph(
          'Encryption does not make a compromised device safe. Do not share a phrase, cipher answer, PIN, password or one-time code. Disconnecting a wallet removes local wallet material but does not delete public transactions or close the account.'
        ),
      ],
    },
    {
      id: 'sharing',
      title: '7. When information is shared',
      blocks: [
        list([
          'With service providers that host infrastructure, send email, screen identity information or process supported payments, limited to what they need for that service.',
          'With sellers or counterparties where needed to fulfil an order or resolve a dispute, taking account of the privacy choices and information needed for the transaction.',
          'With blockchain validators and the public network when you authorise an on-chain transaction.',
          'With regulators, law-enforcement bodies or courts where disclosure is required or lawfully requested.',
          'With a successor or adviser where required for a lawful merger, restructuring or transfer of the service, subject to appropriate protections.',
        ]),
        paragraph(
          'We do not sell personal information. Public blockchain records and information you deliberately publish in a listing or shop are not made private by this policy.'
        ),
      ],
    },
    {
      id: 'international',
      title: '8. Processing locations and safeguards',
      blocks: [
        paragraph(
          'Infrastructure and service providers may process information in countries other than your own. Where international transfer rules apply, Mallchain relies on the safeguards required for that transfer. Ask support if you need information about the providers or safeguards relevant to your request.'
        ),
      ],
    },
    {
      id: 'retention',
      title: '9. Retention and deletion',
      blocks: [
        paragraph(
          'We keep information for as long as needed to provide the service, maintain security and compliance records, resolve disputes and meet legal obligations. The period can depend on the type of record and the feature involved. When information is no longer needed, it is deleted or anonymised where reasonably possible.'
        ),
        paragraph(
          'Some records cannot be removed from the blockchain or may need to be retained for legal or security reasons. Backups can also take time to cycle out. We explain the outcome when a deletion or restriction request affects these records.'
        ),
      ],
    },
    {
      id: 'security',
      title: '10. Security',
      blocks: [
        paragraph(
          'Mallchain uses access controls, encrypted sensitive fields, secure session handling, verification checks and audit records designed to protect information. No system can promise absolute security. We may restrict access or pause a feature when necessary to investigate a suspected incident.'
        ),
        paragraph(
          'Use a unique password, enable two-factor authentication where offered, keep your device updated and be cautious of messages asking for wallet secrets or verification codes. Read the Security & Disclosure page for the current audit and vulnerability-reporting status.'
        ),
      ],
    },
    {
      id: 'rights',
      title: '11. Your privacy rights',
      blocks: [
        paragraph(
          'Depending on where you live and the exceptions that apply, you may ask to access or correct your information, request deletion or restriction, object to a use, receive a portable copy, or withdraw consent. We may need to verify your identity and may be unable to complete a request that would breach another person’s rights, a legal obligation or blockchain immutability.'
        ),
        paragraph(
          'If Kenya’s Data Protection Act applies to you, these requests can include the rights it provides, such as access, correction, deletion, objection and a complaint to the Office of the Data Protection Commissioner. This policy does not claim that Mallchain has been certified or approved by that office.'
        ),
        {
          type: 'links',
          items: [
            { label: 'Make a request or ask a question', href: '#/help', detail: 'Open the Help Center; account verification may be required.' },
          ],
        },
      ],
    },
    {
      id: 'children',
      title: '12. Children',
      blocks: [
        paragraph(
          'Mallchain services are intended for people aged 18 and older. We do not knowingly create accounts for children. If you believe a child has provided personal information, contact support so the account and data can be reviewed.'
        ),
      ],
    },
    {
      id: 'changes',
      title: '13. Changes to this policy',
      blocks: [
        paragraph(
          'We may update this policy when services, providers, legal requirements or data practices change. The version and date at the top identify the current public text. A material change will be communicated through an appropriate in-product notice or other direct channel where required.'
        ),
      ],
    },
  ],
};

export const TOKENOMICS_DOCUMENT: PublicDocument = {
  id: 'tokenomics',
  title: 'Tokenomics & Value Flows',
  navTitle: 'Tokenomics',
  summary:
    'How MLCNS, MLPTS and MALL differ, how issuance and conversion work, and what the current liquidity, burn and payment implementations do—and do not—guarantee.',
  version: '1.0',
  updatedAt: '2026-11-28',
  sections: [
    {
      id: 'reading',
      title: '1. How to read these figures',
      blocks: [
        {
          type: 'callout',
          tone: 'info',
          title: 'Protocol defaults are not live market data',
          text: 'The amounts on this page describe source-code defaults reviewed on 28 November 2026. They are not current supply, circulating supply, price, pool balance or production configuration. Read current state from the chain and authenticated service responses; an unavailable feed must stay unavailable rather than falling back to a claimed live value.',
        },
        paragraph(
          'Mallchain uses three names for different purposes. A display label, a point balance and a native blockchain denomination are not interchangeable. Always check the asset name and unit shown before signing a transaction.'
        ),
      ],
    },
    {
      id: 'assets',
      title: '2. The three assets',
      blocks: [
        {
          type: 'table',
          columns: ['Asset', 'Unit and role', 'Where its value comes from'],
          rows: [
            ['MLCNS (also written MLC/MLCN in source)', 'Six-decimal internal x/mlcoin ledger asset used for transfers, governed issuance, staking rewards, conversion and fiat buy/sell flows.', 'An on-chain algorithmic price feed with configured backend fallbacks. It is not an external order-book quote.'],
            ['MLPTS (Mallpoints)', 'Integer creator-economy points. They are not six-decimal tokens.', 'A configurable platform peg, with a source default of KSh 2 per point. The peg is not a guaranteed market or redemption rate.'],
            ['MALL', 'The interface label for the native stake denomination, with six decimals. Used by current marketplace checkout, escrow and network gas.', 'Native network economics. No fixed MALL supply cap is established by the reviewed source.'],
          ],
        },
        paragraph(
          'Current marketplace listing prices and escrow are denominated in MALL, not MLCNS or MLPTS. Network gas is charged separately from the escrowed amount. Custom MLCNS staking is also separate from native MALL staking.'
        ),
      ],
    },
    {
      id: 'mlcns',
      title: '3. MLCNS supply and issuance',
      blocks: [
        paragraph(
          'The default x/mlcoin genesis declares 670 million MLCNS in total supply and reserves 415.5 million for scheduled emissions. Those defaults do not prove the supply of a running network. A separately authorised bank-minting message can create bank-denomination mlcoin outside the internal ledger’s supply caps, so similarly named balances must not be combined without checking their denomination and accounting source.'
        ),
        {
          type: 'table',
          columns: ['Schedule phase', 'Default monthly emission'],
          rows: [
            ['Months 1–36', '3,000,000 MLCNS before the issuance haircut'],
            ['Months 37–72', '1,500,000 MLCNS before the issuance haircut'],
            ['Months 73–108', '750,000 MLCNS before the issuance haircut'],
            ['Later phases', 'The monthly amount halves every 36 months'],
          ],
        },
        paragraph(
          'Governed internal minting applies total-supply, request and monthly limits. Its default 1% automatic burn is an issuance haircut: only the net amount is credited while the haircut increases the burned counter. The per-activity position ledger records buy, sell, transfer, mint, convert, burn, fee, stake, unstake and reward activity; it records what happened and does not itself define activity-specific reward weights or entitlements.'
        ),
        paragraph(
          'The first schedule tick establishes the absolute emission start anchor. A production start date, current month, current emission and remaining supply must therefore be read from chain state rather than inferred from a build date or this table.'
        ),
      ],
    },
    {
      id: 'mlpts',
      title: '4. MLPTS issuance and conversion',
      blocks: [
        paragraph(
          'MLPTS awards require the configured points issuer. The chain enforces a default monthly issuance ceiling of 10 billion points. M-Pesa point purchases and some creator-economy balances are accounted for by backend records as well as chain state; the displayed total can combine those sources.'
        ),
        paragraph(
          'The source conversion formula uses the configured MLPTS KSh peg divided by the MLCNS mid-price, then applies the chain’s fixed-point scale and rate bounds. The signer proposes the rate; the chain checks its bounds but does not independently verify the backend’s price provenance.'
        ),
        {
          type: 'table',
          columns: ['Default conversion window', 'Who can convert'],
          rows: [
            ['15th day of each month', 'Badge holders, when the configured window is open'],
            ['27 December', 'Non-badge holders, when the configured annual window is open'],
          ],
        },
        paragraph(
          'Conversion remains subject to the configured calendar, point balance, rate bounds and MLCNS issuance limits. There is no separate direct MLPTS-to-KES redemption route in the reviewed source.'
        ),
        {
          type: 'callout',
          tone: 'warning',
          title: 'Production conversion is not verified',
          text: 'The current backend conversion route credits MLCNS through a development faucet helper that rejects production mode. Until a production settlement path is enabled and verified, MLPTS conversion must not be described as operational or guaranteed.',
        },
      ],
    },
    {
      id: 'mall',
      title: '5. MALL, staking and marketplace settlement',
      blocks: [
        paragraph(
          'MALL is the native stake asset. Marketplace checkout escrows MALL for each seller, and the wallet needs native gas for chain operations. A listing price is a token amount; it is not a Kenyan-shilling quote.'
        ),
        paragraph(
          'Custom MLCNS staking uses a separate lock, with a source default of 90 days. The principal is returned when unstaked; rewards are newly issued MLCNS and remain subject to issuance rules. Native MALL staking and custom MLCNS staking therefore have different assets, mechanics and risks.'
        ),
        paragraph(
          'Buyer release and seller-approved refund are on-chain actions. Release is not automatic. The storefront’s seven-day disputed-release delay is supplied by the client rather than enforced as a consensus filing deadline, and the current marketplace module has no built-in evidence or arbitration handler.'
        ),
      ],
    },
    {
      id: 'pricing',
      title: '6. Pricing and conversion rates',
      blocks: [
        paragraph(
          'The reviewed MLCNS price engine adjusts on-chain prices using activity and direct-trade rules. Source defaults start at KSh 0.62 for buys and KSh 0.58 for sells, with 1.5× ceilings and a 10%-per-tick circuit breaker. These are algorithmic protocol values, not evidence of exchange listing or external market discovery.'
        ),
        paragraph(
          'When the chain price cannot be read, the backend can return configured default prices and label the source accordingly. A default or stale value must not be displayed as a live quote. Conversion estimates can also inherit a fallback price, so users should check the rate source and final transaction result.'
        ),
      ],
    },
    {
      id: 'burn',
      title: '7. Burning, sales and fees',
      blocks: [
        list([
          'Explicit MsgBurnMallcoin destroys the signer’s unlocked internal MLCNS balance and updates the internal burned and circulating counters.',
          'The default 1% automatic burn is a haircut on newly issued MLCNS, not a 1% charge on every transfer or purchase.',
          'On-chain MLCNS sales reduce internal circulating supply but do not increment BurnedTotal.',
          'Transfer fees accumulate in protocol accounting; they are not automatically destroyed.',
          'Marketplace escrow has no automatic burn rule.',
        ]),
        {
          type: 'callout',
          tone: 'warning',
          title: 'A cash-out does not guarantee its preview burn percentage',
          text: 'The cash-out service can continue settlement when its follow-up burn fails, leaving the unburned amount for reconciliation. Burn percentages shown before settlement are policy estimates, not proof that tokens were destroyed.',
        },
      ],
    },
    {
      id: 'liquidity',
      title: '8. Liquidity reserve and delayed payments',
      blocks: [
        paragraph(
          'The backend reserve is a Mongo-derived net-margin ledger, not an on-chain automated market maker, a segregated bank reserve or an independently audited fund. It counts credited MLCNS purchases and successful fiat MLPTS purchases as inflow, subtracts completed withdrawals, and treats in-flight payouts as committed outflow. Badge purchases are excluded from the pool.'
        ),
        {
          type: 'table',
          columns: ['Measure', 'Source default'],
          rows: [
            ['Normal reserve floor', '20% of cumulative pool inflow'],
            ['72-hour SLA exception floor', '5% of cumulative pool inflow'],
            ['Minimum configurable floor', '1%; a 0% floor is not permitted'],
            ['Drawable amount', 'max(0, available − committed − reserve floor)'],
          ],
        },
        paragraph(
          'The 72-hour service can release, retry or cancel held withdrawals, but it is not an unconditional completion guarantee. If pool state cannot be read, enforcement can be deferred and a failed payout can remain escalated. Provider failures, account checks and liquidity constraints can still delay or prevent cash-out.'
        ),
      ],
    },
    {
      id: 'payments',
      title: '9. M-Pesa and fiat availability',
      blocks: [
        paragraph(
          'The source includes authenticated M-Pesa STK purchase, provider callback, status and cash-out routes. Cash-out also applies price, minimum, wallet-age, weekly-limit, AML and liquidity checks. Exact deployed limits depend on configuration and must be read from the transaction flow rather than assumed from source defaults.'
        ),
        {
          type: 'callout',
          tone: 'warning',
          title: 'Purchase crediting is blocked in production mode as written',
          text: 'Both the MLCNS purchase-credit route and the MLPTS conversion route call a helper that is hard-disabled when NODE_ENV is production. A phone prompt or confirmed provider callback is therefore not proof that MLCNS was credited. A production settlement service must be implemented, configured and verified before these flows are advertised as live.',
        },
        paragraph(
          'Do not send money directly to an operator or retry a payment because a screen is slow. Check the official transaction status first. Provider availability, settlement, fees and exchange rates can change independently of the blockchain.'
        ),
      ],
    },
    {
      id: 'rewards',
      title: '10. Marketplace rewards, referrals and badges',
      blocks: [
        paragraph(
          'Referral codes and signup or wallet-linkage rewards are implemented. Referral history is not yet populated. Marketplace purchases do not currently generate automatic shopping rewards, cashback, merchant commissions or fee discounts.'
        ),
        paragraph(
          'A paid gold badge is a membership feature, not seller identity verification. Public seller pages do not currently display a KYC verdict or verified-seller filter. No merchant checkout plugin, USSD flow or dedicated low-bandwidth checkout is currently offered.'
        ),
      ],
    },
    {
      id: 'risk',
      title: '11. Risk and current status',
      blocks: [
        paragraph(
          'Digital assets and points can lose value or become unavailable. Protocol parameters, service configuration and conversion windows can change. Nothing in this document is a promise of profit, a guaranteed redemption, investment advice or an independent audit of reserves.'
        ),
        {
          type: 'links',
          items: [
            { label: 'Security & Disclosure', href: '#/security-audit', detail: 'Independent-audit status, verification limits and vulnerability reporting.' },
            { label: 'Terms of Service', href: '#/terms', detail: 'Rules for wallets, marketplace activity, payments and risk.' },
            { label: 'Documentation', href: '#/docs', detail: 'Network, node, wallet and developer availability.' },
          ],
        },
      ],
    },
  ],
};

export const DOCS_DOCUMENT: PublicDocument = {
  id: 'docs',
  title: 'Documentation',
  navTitle: 'Docs',
  summary:
    'A practical map of the network, wallets, marketplace and operator tools, with clear labels for what is available and what is still in development.',
  version: '1.0',
  updatedAt: '2026-11-28',
  sections: [
    {
      id: 'start',
      title: '1. Start here',
      blocks: [
        {
          type: 'links',
          items: [
            { label: 'Browse the marketplace', href: '#/marketplace', detail: 'Read the public catalog without an account. Checkout and seller tools require access.' },
            { label: 'Open the blockchain explorer', href: '#/explorer', detail: 'Read public blocks and transactions without an account.' },
            { label: 'Run a node', href: '#/run-node', detail: 'Architecture bundles, checksums, setup steps and the current peer limitation.' },
            { label: 'Tokenomics', href: '#/tokenomics', detail: 'Asset roles, issuance and value-flow disclosures.' },
            { label: 'Help Center', href: '#/help', detail: 'Account-specific troubleshooting; sign-in may be required.' },
          ],
        },
      ],
    },
    {
      id: 'network',
      title: '2. Network architecture',
      blocks: [
        paragraph(
          'Mallchain is a Cosmos-SDK blockchain using CometBFT for consensus. Full nodes download blocks, execute state transitions and serve chain data. The website and backend are convenient interfaces to that network; a locally running node provides an independent way to verify the same state.'
        ),
        paragraph(
          'The public status feed reports the reference node’s view, including chain ID, block height, node version, measured block time and production state. Its transaction count describes that node’s transaction index, not all transactions ever executed across every historical state.'
        ),
      ],
    },
    {
      id: 'assets',
      title: '3. Asset names and units',
      blocks: [
        {
          type: 'table',
          columns: ['Name', 'Role', 'Important distinction'],
          rows: [
            ['MLCNS', 'Blockchain asset', 'A market price may be available from the on-chain market feed. It is not the asset held in marketplace escrow.'],
            ['MLPTS', 'Mallpoints used in the creator economy', 'Its KSh value is a configured platform peg, not a live exchange-market quote.'],
            ['MALL', 'Native stake asset used by the marketplace and gas', 'Marketplace prices and escrow use six base decimals. Network gas is a separate cost.'],
          ],
        },
      ],
    },
    {
      id: 'wallets',
      title: '4. Wallets and transaction signing',
      blocks: [
        paragraph(
          'The application creates or imports a Cosmos-style mnemonic and derives a mall address. The wallet signs transactions locally. Keep the recovery phrase offline and never give it to support. A wallet can be disconnected from a browser without closing the account.'
        ),
        paragraph(
          'Wallet linking is optional and uses a signature to prove control of an address. Linking does not transfer custody of the phrase to Mallchain. Transaction signing, network fees and finality remain wallet and chain operations.'
        ),
      ],
    },
    {
      id: 'marketplace',
      title: '5. Marketplace flow',
      blocks: [
        list([
          'The catalog is public, off-chain discovery data. Account access is needed for account-specific order, listing and shop actions.',
          'Checkout creates an on-chain MALL escrow for each seller. The listing price is a token amount, not a KSh amount.',
          'Delivery confirmation releases escrow through the marketplace flow. Check the transaction result rather than assuming a request succeeded.',
          'The storefront requests a seven-day delay for disputed escrow release. The chain does not enforce that as a filing deadline, release is not automatic, and the current module has no evidence or arbitration handler.',
        ], true),
      ],
    },
    {
      id: 'nodes',
      title: '6. Node operation and public infrastructure',
      blocks: [
        paragraph(
          'Architecture-specific node bundles, documentation and SHA256 checksums are distributed through the backend. Verify a bundle before running it. The current reference-node network conditions do not provide a stable public peer address; the Run a Node page explains the operator-dial workaround.'
        ),
        paragraph(
          'RPC examples in the operator guide are for local access. A public third-party RPC endpoint is not currently advertised. Do not expose a node’s administrative or unrestricted interfaces to the internet.'
        ),
      ],
    },
    {
      id: 'contracts',
      title: '7. Smart contracts and developer tools',
      blocks: [
        paragraph(
          'The application includes a local-only WASM inspection lab. It checks module structure and the chain’s custom contract ABI without executing, signing or uploading the file. Browser deployment and execution are unavailable because the former standard-CosmWasm client did not match the chain’s custom message schemas. No published Mallchain JavaScript or Python SDK package is currently advertised.'
        ),
        paragraph(
          'No canonical public source repository is currently advertised. Older documentation and package names must not be treated as proof of an official repository, security policy or release channel.'
        ),
        paragraph(
          'A public testnet faucet is not currently advertised from the Developer Hub. Do not treat a private or environment-specific funding service as a public faucet. Operator resources and the current contract status are shown in Developer Hub after sign-in.'
        ),
      ],
    },
    {
      id: 'payments',
      title: '8. M-Pesa and fiat flows',
      blocks: [
        paragraph(
          'The source includes M-Pesa STK purchase, provider callback, status and cash-out routes. In the source reviewed on 28 November 2026, MLCNS purchase crediting and MLPTS conversion call a development crediting helper that is hard-disabled in production mode. Those flows must not be treated as operational until a production settlement path is enabled and verified.'
        ),
        {
          type: 'callout',
          tone: 'warning',
          title: 'Check settlement, not just the phone prompt',
          text: 'A provider confirmation does not by itself prove that MLCNS was credited. Cash-out separately depends on provider configuration, account checks, limits and liquidity. Check the official transaction status before retrying, and read Tokenomics & Value Flows for the current limitations.',
        },
      ],
    },
    {
      id: 'developer-api',
      title: '9. Developer API',
      blocks: [
        paragraph(
          'Developer Hub provides read-only chain-query API documentation and API-key-authenticated endpoints after sign-in. The repository OpenAPI file is a local, non-exhaustive draft; it does not publish marketplace checkout routes. A merchant checkout plugin is not currently available.'
        ),
        {
          type: 'links',
          items: [
            { label: 'Developer Hub', href: '#/devhub', detail: 'Sign in to read the current API documentation, bundle listing and inspection-only WASM lab.' },
          ],
        },
      ],
    },
    {
      id: 'referrals',
      title: '10. Referrals and merchant tools',
      blocks: [
        paragraph(
          'Referral codes and signup or wallet-linkage rewards are implemented. Referral history is not yet populated, and marketplace purchases do not currently earn automatic purchase rewards or fee discounts. Do not treat a signup incentive as a purchase cashback programme.'
        ),
        paragraph(
          'Merchant shop and listing creation requires an account, verified wallet linkage and the applicable identity checks. Public seller pages do not currently show a KYC verdict or offer a verified-seller filter. A paid gold badge is not proof of seller identity. No merchant-specific fee benefit, checkout plugin, USSD flow or dedicated low-bandwidth checkout is currently advertised.'
        ),
      ],
    },
    {
      id: 'support',
      title: '11. Support and disclosures',
      blocks: [
        {
          type: 'links',
          items: [
            { label: 'Security & Disclosure', href: '#/security-audit', detail: 'Audit status, safe reporting and current limitations.' },
            { label: 'Terms of Service', href: '#/terms', detail: 'Rules and risk disclosures for using the service.' },
            { label: 'Privacy Policy', href: '#/privacy', detail: 'Data practices and privacy rights.' },
          ],
        },
      ],
    },
  ],
};

export const SECURITY_DOCUMENT: PublicDocument = {
  id: 'security-audit',
  title: 'Security & Disclosure',
  navTitle: 'Security',
  summary:
    'The current security posture, verification boundaries and how to request a private reporting channel. Internal testing is described honestly and is not presented as an independent audit.',
  version: '1.0',
  updatedAt: '2026-11-28',
  sections: [
    {
      id: 'status',
      title: '1. Audit status',
      blocks: [
        {
          type: 'callout',
          tone: 'warning',
          title: 'No independent third-party audit report is currently published',
          text: 'Mallchain maintains internal review material and runs automated checks and regression tests. Those activities are useful evidence of engineering work, but they are not an independent security audit and do not establish that the platform has no vulnerabilities.',
        },
        paragraph(
          'No paid public bug-bounty program is currently advertised. A reward, safe-harbour promise or response deadline must not be inferred from this page. If a formal program is introduced, its scope, rules and exclusions will be published separately.'
        ),
      ],
    },
    {
      id: 'boundaries',
      title: '2. Security boundaries',
      blocks: [
        list([
          'Your wallet recovery phrase and signing secrets belong on your device. Support cannot recover a lost phrase or reverse a signed blockchain transaction.',
          'The marketplace catalog is off-chain data. Product authenticity, seller conduct and fulfilment are not guaranteed by the existence of an on-chain escrow.',
          'The current marketplace module has no evidence-submission or arbitration handler. The storefront’s seven-day disputed-release delay is client-supplied and release is not automatic.',
          'Blockchain addresses and transactions are public. Account encryption and privacy settings cannot make on-chain history private.',
          'M-Pesa, identity-screening, hosting and infrastructure providers introduce dependencies outside the blockchain’s trust model.',
          'Status pages and API responses describe the systems that answered at that time. A stale or unavailable feed is not proof that the network stopped producing blocks.',
        ]),
      ],
    },
    {
      id: 'reporting',
      title: '3. Report a vulnerability',
      blocks: [
        paragraph(
          'A dedicated private security mailbox and repository security policy are not currently published or verified. Use the Help Center after signing in to ask for a secure reporting channel. Include a description, affected component, reproduction steps and potential impact only through that channel. Do not test against another person’s account or data, disrupt service, or publicly disclose an issue before it can be assessed.'
        ),
        {
          type: 'callout',
          tone: 'warning',
          title: 'Never include secrets in a report',
          text: 'Remove recovery phrases, private keys, passwords, session cookies, CSRF tokens, one-time codes, customer records and production credentials. Redact logs before sending them.',
        },
        paragraph(
          'If you cannot safely describe the issue without account data, do not paste it into a public listing, review or support subject line. Ask support for a private channel first. This page does not advertise a guaranteed response SLA or a paid bounty.'
        ),
        {
          type: 'links',
          items: [
            { label: 'Help Center', href: '#/help', detail: 'Sign in to request a secure vulnerability-reporting channel.' },
            { label: 'Privacy Policy', href: '#/privacy', detail: 'How security and compliance records are handled.' },
          ],
        },
      ],
    },
    {
      id: 'verification',
      title: '4. Verification and limitations',
      blocks: [
        paragraph(
          'Automated tests, dependency scanning, type checks and internal code review can find classes of defects. They cannot prove correct economic behaviour, third-party configuration, production key custody, payment settlement or resistance to every attack. Claims in product pages should be read with these limits in mind.'
        ),
        paragraph(
          'Deployment status can change independently of source code. A feature present in the repository may not yet be active on a live network, and a public service may be paused while an operational issue is investigated.'
        ),
      ],
    },
    {
      id: 'incidents',
      title: '5. Suspected incident or loss',
      blocks: [
        list([
          'Stop further transactions if you suspect your account or wallet is compromised.',
          'Change the account password and revoke affected sessions through the available security controls.',
          'Preserve transaction hashes, timestamps and redacted screenshots as evidence.',
          'Contact support. Never pay an unsolicited “recovery agent” or share a recovery phrase to reverse a transfer.',
        ], true),
      ],
    },
    {
      id: 'privacy-law',
      title: '6. Privacy and Kenyan data-protection requests',
      blocks: [
        paragraph(
          'The Privacy Policy explains data handling and the rights available under applicable law, including requests under Kenya’s Data Protection Act where it applies. Publishing this policy is not an ODPC certification, registration claim or legal opinion. A person who believes their data-protection rights were not respected may use the complaint channels available to them.',
        ),
      ],
    },
  ],
};

export const PUBLIC_DOCUMENTS: PublicDocument[] = [
  TERMS_DOCUMENT,
  PRIVACY_DOCUMENT,
  TOKENOMICS_DOCUMENT,
  DOCS_DOCUMENT,
  SECURITY_DOCUMENT,
];

export function getPublicDocument(id: PublicDocument['id']): PublicDocument {
  const document = PUBLIC_DOCUMENTS.find((entry) => entry.id === id);
  if (!document) throw new Error(`Unknown public document: ${id}`);
  return document;
}
