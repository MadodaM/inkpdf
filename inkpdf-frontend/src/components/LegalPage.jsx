import React, { useState } from 'react';
import { ArrowLeft, ShieldCheck, FileText, RotateCcw, ChevronDown, ChevronUp } from 'lucide-react';

const POLICIES = {
  terms: {
    title: 'Terms of Service',
    subtitle: 'inkpdf.co • Effective 24 November 2026 • Last Updated: 24 November 2026',
    icon: FileText,
    sections: [
      {
        heading: '1. Introduction and Acceptance of These Terms',
        body: [
          'These Terms of Service (“Terms”) govern your access to and use of InkPDF, available at inkpdf.co, including its website, browser-based PDF tools, account services, free features, paid subscription features, and related functionality.',
          'InkPDF is operated by Seabe Digital (Pty) Ltd (“InkPDF”, “we”, “us”, or “our”). By accessing the website, creating an account, using a PDF tool, purchasing InkPDF Pro, or otherwise using our services, you agree to these Terms. If you do not agree to these Terms, you must discontinue use of InkPDF.',
          'These Terms should be read together with our Privacy Policy and POPIA Notice, our Refund, Cancellation and Billing Policy, and any additional terms displayed when using a particular feature or service. Where a specific feature has additional terms, applicable South African law takes precedence, and feature-specific terms apply only to the extent consistent with these Terms and the law.',
        ],
      },
      {
        heading: '2. Applicable Law and Consumer Rights',
        body: [
          'InkPDF operates subject to the laws of the Republic of South Africa, including, where applicable: the Consumer Protection Act 68 of 2008 (“CPA”), the Electronic Communications and Transactions Act 25 of 2002 (“ECTA”), the Protection of Personal Information Act 4 of 2013 (“POPIA”), and applicable intellectual property, contract, and electronic communications laws.',
          'Nothing in these Terms is intended to exclude, restrict, or override any consumer right, statutory protection, warranty, or remedy that cannot lawfully be excluded or restricted. If any provision is found unlawful, invalid, or unenforceable, it will be interpreted or limited to the minimum extent necessary to make it lawful, while remaining provisions continue to apply.',
        ],
      },
      {
        heading: '3. Description of the InkPDF Service',
        body: [
          'InkPDF provides browser-based tools designed to help users work with PDF documents, including viewing, merging multiple PDFs, splitting PDFs, compressing PDFs, signing PDFs electronically or inserting signature elements, reorganising or managing pages, using additional PDF-related tools, and accessing enhanced features through an InkPDF Pro subscription.',
          'The exact availability of individual tools, file formats, file-size limits, and features may vary according to the current product offering. We may add, modify, improve, or discontinue individual features, subject to applicable law and any contractual or consumer rights that may apply.',
        ],
      },
      {
        heading: '4. Local PDF Processing and Document Privacy',
        body: [
          '4.1 Browser-based processing: InkPDF is designed to process supported PDF documents locally within your browser using WebAssembly (“WASM”) and related client-side technologies. Where a tool operates entirely locally, the PDF document is processed on your device, PDF contents are not uploaded to InkPDF servers for that tool’s document-processing function, InkPDF does not retain a server-side copy merely because you use that local tool, and the resulting file is made available for you to download or save to your own device.',
          '4.2 Scope of the local-processing commitment: The local-processing model applies only to tools and features implemented to operate locally. Account registration, authentication, subscription management, payment processing, usage limits, security monitoring, support requests, and website operation may involve processing information outside your browser. Where a feature requires document upload, cloud processing, external integration, or additional personal information, InkPDF will provide appropriate information before or when it is used.',
          '4.3 Your documents remain your responsibility: You retain ownership of your PDF documents and their contents, and are responsible for ensuring you have the right to access, modify, copy, sign, share, or otherwise use each document.',
          '4.4 Keep your own backups: Because locally processed files may not be stored on InkPDF servers, InkPDF may be unable to recover documents or edits that are lost, corrupted, overwritten, deleted, or not successfully downloaded. Keep original copies and backups, confirm downloads, inspect the output PDF before relying on it, save files securely, and do not use InkPDF as your sole document storage or backup service.',
        ],
      },
      {
        heading: '5. User Accounts and Registration',
        body: [
          'When creating an account, you agree to provide accurate, current information and are responsible for keeping account information accurate, maintaining password confidentiality, using reasonable security measures, not sharing credentials in a way that compromises security, and notifying InkPDF promptly of suspected unauthorised access.',
          'You must not create accounts using false identities, impersonate another person or organisation, or use another person’s account without authorisation. InkPDF may apply authentication controls, verification procedures, security alerts, and temporary restrictions where suspicious activity is detected.',
        ],
      },
      {
        heading: '6. Free Account Quota',
        body: [
          '6.1 Free usage allowance: Free InkPDF accounts include up to 3 PDF operations per rolling 24-hour period to support service availability, abuse prevention, and operational sustainability.',
          '6.2 Rolling 24-hour calculation: Quota is calculated over a rolling 24-hour period rather than necessarily resetting at midnight, depending on when previous operations were performed.',
          '6.3 What counts as an operation: An operation is a completed or initiated use of a qualifying PDF tool that consumes the available usage allowance under InkPDF’s published usage rules and technical implementation.',
          '6.4 Quota controls and enforcement: You must not circumvent the free quota through multiple accounts or false identities, manipulate authentication/account identifiers, interfere with quota tracking, exploit technical defects, or use automated requests/scripts to evade limits. Reaching the quota may restrict further quota-limited operations until allowance refreshes or you purchase InkPDF Pro.',
        ],
      },
      {
        heading: '7. InkPDF Pro Subscription',
        body: [
          '7.1 Subscription price: InkPDF Pro is offered at R150.00 ZAR per month for unlimited PDF operations and Pro tools during the active paid period, subject to these Terms, technical restrictions, and anti-abuse controls. Any applicable taxes, payment fees, or additional charges are disclosed before purchase where required by law.',
          '7.2 Monthly recurring billing: InkPDF Pro is a recurring monthly subscription that charges your selected payment method at the start of each billing period and renews monthly until cancelled or terminated.',
          '7.3 Subscription benefits: An active subscription may include unlimited PDF operations for ordinary permitted use, access to Pro tools and enhanced features, and removal or relaxation of free-account limits as described on the website.',
          '7.4 Meaning of unlimited use: “Unlimited operations” means freedom from the standard 3-operation rolling 24-hour free limit, not exemption from technical limits, security controls, anti-abuse protections, or restrictions against automated bulk activity, excessive requests impairing availability, platform disruption/damage, unauthorised commercial exploitation, circumvention of safeguards, or materially excessive use threatening service integrity.',
          '7.5 Subscription activation: Pro access is normally activated after payment confirmation. If delayed due to a payment-provider issue, synchronisation problem, or technical error, contact support and retain your payment confirmation or receipt.',
        ],
      },
      {
        heading: '8. Cancellation of InkPDF Pro',
        body: [
          '8.1 Cancel at any time: You may cancel InkPDF Pro at any time through the Billing tab in your InkPDF account to stop future automatic renewals.',
          '8.2 Access after cancellation: Unless applicable law or displayed subscription terms require otherwise, cancelling does not immediately remove paid Pro benefits—you retain Pro access through the end of your current paid 30-day billing period, after which recurring charges stop and your account may revert to the free plan with its limits and restrictions.',
          '8.3 Cancellation confirmation: Retain your cancellation confirmation where available, or contact billing@inkpdf.co with your account email and issue details if unable to cancel in the Billing tab.',
          '8.4 Statutory cancellation rights: Nothing in this section limits any statutory cancellation or cooling-off right under applicable law, including electronic transaction or direct marketing laws.',
        ],
      },
      {
        heading: '9. Billing, Payment Failures and Refunds',
        body: [
          '9.1 Payment authorisation: You authorise InkPDF and its payment service providers to process subscription payments using your selected method. InkPDF does not claim to store full payment-card details unless expressly provided by its payment architecture and privacy disclosures.',
          '9.2 Failed payments: If a recurring payment fails, InkPDF may notify you, request updated payment details, retry payment where permitted, temporarily suspend Pro features, revert to free access, or cancel after reasonable attempts. Valid amounts for an already-supplied period remain payable subject to applicable law.',
          '9.3 Refund policy: Refunds, billing corrections, duplicate charges, accidental purchases, service-related refund requests, and payment disputes are governed by InkPDF’s Refund, Cancellation and Billing Policy, without removing statutory remedies under South African law.',
          '9.4 Duplicate or erroneous charges: Email billing@inkpdf.co with your account email, transaction reference, date of charge, and brief explanation. Never send full card details or passwords by email.',
        ],
      },
      {
        heading: '10. Acceptable Use',
        body: [
          'You agree to use InkPDF lawfully, responsibly, and without infringing rights, security, or service availability. You must not use InkPDF to violate laws or regulations; infringe IP or privacy rights; process/distribute/modify documents unlawfully; commit fraud, impersonation, forgery, or identity theft; distribute malware or harmful files; attempt unauthorised access; abuse auth or quota controls; probe or scan security without written authorisation; reverse engineer/decompile protected code beyond legal allowances; disrupt the platform; use abusive bots/scripts; bypass payment/access restrictions; misrepresent identity/affiliation; process data without authority; or harass, threaten, or harm others.',
        ],
      },
      {
        heading: '11. Your Responsibility for Documents and Content',
        body: [
          'You are solely responsible for the documents and content you process using InkPDF, subject to statutory responsibilities placed on InkPDF. You represent that you own or have permission to use the documents, do not infringe others’ rights, have authority to process personal, confidential, commercial, or sensitive information in them, comply with applicable confidentiality/privacy/regulatory obligations, and do not facilitate unlawful activity.',
          'InkPDF does not ordinarily review locally processed PDF contents, does not warrant legality, authenticity, accuracy, or suitability of user documents, and is not a substitute for professional legal, financial, medical, regulatory, or technical advice.',
        ],
      },
      {
        heading: '12. Electronic Signatures and Document Integrity',
        body: [
          'Unless expressly stated otherwise for a specific feature, InkPDF does not represent that inserting a signature image, drawing, or signature field constitutes a legally valid advanced electronic signature, meets every statutory/regulatory/contractual requirement, verifies signatory identity or authority, certifies document integrity, or provides a qualified digital certificate or independent trust service.',
          'Modifying a PDF may affect existing digital signatures, certificates, metadata, annotations, accessibility features, or security settings. Always verify the final document before relying on it.',
        ],
      },
      {
        heading: '13. Intellectual Property',
        body: [
          '13.1 InkPDF ownership: The website, brand, logo, design, software, interface, code, documentation, graphics, and service materials are owned by InkPDF or its licensors and protected by applicable IP laws.',
          '13.2 Limited right to use the service: InkPDF grants a limited, non-exclusive, non-transferable, revocable right to access and use the service for its intended purposes without transferring ownership of software, code, or brand assets.',
          '13.3 Restrictions: You must not copy/redistribute protected software or materials, resell/sublicense access, remove proprietary notices, unlawfully copy materials to build a competing service, or imply unauthorised endorsement/affiliation.',
          '13.4 User documents: You retain rights in your documents. Feedback or suggestions may be used by InkPDF to improve services without compensation, without transferring ownership of your personal documents or confidential information.',
        ],
      },
      {
        heading: '14. Privacy and Personal Information',
        body: [
          'InkPDF processes personal information under its Privacy Policy and POPIA Notice to create/maintain accounts, authenticate users, enforce free usage limits, manage Pro subscriptions, process payments/receipts, provide support, maintain security/prevent abuse, diagnose errors, and comply with legal obligations.',
          'Where processing is local, PDF contents are not uploaded to InkPDF servers for that local function, though account, usage, billing, technical, and support data may be processed.',
        ],
      },
      {
        heading: '15. Security and Service Integrity',
        body: [
          'InkPDF takes reasonable steps to protect the service and data it processes, but no website, software, browser, network, or transmission can be guaranteed completely secure. Maintain device and browser security, protect credentials, avoid public/shared devices for sensitive files without safeguards, download only to safe locations, and verify downloaded files before opening or sharing.',
        ],
      },
      {
        heading: '16. Availability, Maintenance and Technical Limitations',
        body: [
          'Uninterrupted availability cannot be guaranteed and may be affected by connectivity, browser compatibility, device performance/memory, WASM or browser restrictions, third-party payment/auth services, hosting outages, software defects, maintenance/updates, or events beyond InkPDF’s reasonable control. InkPDF may temporarily suspend or limit access where reasonably necessary and will endeavour to minimise disruption and give notice of planned material outages where practical.',
        ],
      },
      {
        heading: '17. No Guarantee of Document Results',
        body: [
          'InkPDF does not guarantee every document will process successfully or that processed files will be identical to the original beyond the intended edit, as results depend on PDF structure/format, fonts/images/objects/metadata, encryption/passwords, digital signatures/certification, corruption, device/browser capabilities, file size/complexity, and reader compatibility. Always keep originals and verify page order, rendering, completeness, layout, signatures, accessibility, metadata, and file opening.',
        ],
      },
      {
        heading: '18. Third-Party Services and Links',
        body: [
          'InkPDF may use or link to third-party payment processors, hosting/infrastructure providers, authentication services, analytics tools, or external sites governed by their own terms and privacy policies. InkPDF does not control independent third-party operations or imply endorsement by linking to them, while taking reasonable steps to select and manage essential service providers.',
        ],
      },
      {
        heading: '19. Service Changes and Feature Discontinuation',
        body: [
          'InkPDF may update, improve, modify, or discontinue features for product improvement, security, technical compatibility, legal/regulatory compliance, infrastructure needs, user feedback, or operational sustainability. For material changes significantly affecting a paid subscription or purchased service, InkPDF will endeavour to give reasonable notice and respect applicable consumer rights.',
        ],
      },
      {
        heading: '20. Suspension and Termination',
        body: [
          '20.1 Suspension for security or misuse: InkPDF may temporarily suspend or restrict access to investigate suspected fraud/abuse, protect account security, prevent unauthorised access, address platform threats, enforce quota/subscription controls, comply with law, or prevent material disruption.',
          '20.2 Termination for serious breach: InkPDF may terminate or permanently restrict accounts for material or repeated breaches, unlawful activity, security compromise, or serious risk, giving reasonable notice and opportunity to remedy where practical and safe.',
          '20.3 User account deletion: You may initiate account deletion in account settings, which may remove access, usage history, and subscription features, while certain billing, transaction, security, legal, or backup records may be retained as permitted or required by law.',
          '20.4 Subscription termination: Paid access upon cancellation or termination is governed by subscription terms, the Refund, Cancellation and Billing Policy, and applicable law.',
        ],
      },
      {
        heading: '21. Disclaimers and Warranties',
        body: [
          'InkPDF is provided on an “as available” basis subject to non-excludable statutory rights. To the extent permitted by law, InkPDF does not warrant uninterrupted availability, successful processing of every PDF, universal browser/device compatibility, error-free operation, fitness for a particular professional/legal purpose, meeting every user requirement, or recovery of locally lost files. Statutory rights and remedies under the CPA and applicable law remain preserved.',
        ],
      },
      {
        heading: '22. Limitation of Liability',
        body: [
          'To the extent permitted by applicable law, InkPDF is not liable for indirect or consequential loss (including loss of profit, business interruption, loss of opportunity, or loss of data) or loss arising from failure to backup/verify documents, inaccurate/incomplete source files, user error/misuse, device/browser/network failure, compromised user credentials, external third-party issues beyond reasonable control, or unintended use.',
          'Nothing limits or excludes liability where prohibited by South African law, including gross negligence or wilful misconduct where non-excludable, fraud or fraudulent misrepresentation, death or personal injury where non-excludable, statutory duty breaches, or consumer rights/remedies under the CPA.',
        ],
      },
      {
        heading: '23. Indemnity',
        body: [
          'To the extent permitted by law, you agree to be responsible for claims, losses, or expenses arising directly from your unlawful use of InkPDF, infringement of another person’s rights, or material breach of these Terms—excluding losses caused by InkPDF’s own unlawful conduct, negligence, breach of statutory obligations, or non-transferable liabilities under consumer-protection law.',
        ],
      },
      {
        heading: '24. Complaints and Support',
        body: [
          'Contact General Support at support@inkpdf.co, Billing and Subscription Support at billing@inkpdf.co, or Privacy Requests at privacy@inkpdf.co, including your account email (where relevant), issue description, date/approximate time, transaction reference, and steps already taken—without sending passwords, full card details, or unnecessary sensitive personal information. You retain the right to approach a competent regulator, ombud, tribunal, or court.',
        ],
      },
      {
        heading: '25. Dispute Resolution',
        body: [
          'Parties should first endeavour to resolve disputes through good-faith communication, and may pursue any lawful remedy or refer complaints to a South African consumer-protection body, regulator, ombud, or court without waiving statutory rights.',
        ],
      },
      {
        heading: '26. Changes to These Terms',
        body: [
          'InkPDF may update these Terms on inkpdf.co with a revised “Last Updated” date for service updates, new tools/subscription features, legal/regulatory changes, security/operational needs, payment/account changes, or clarifications, providing reasonable notice of material changes affecting existing users. Continued use or cancelling before a revised price/change takes effect applies subject to law.',
        ],
      },
      {
        heading: '27. Electronic Communications and Records',
        body: [
          'You agree InkPDF may communicate electronically regarding registration/verification, subscription activation/renewal, receipts, billing issues, security alerts, service announcements, support responses, and policy updates. Keep copies of receipts and confirmations and save or print these Terms for your records.',
        ],
      },
      {
        heading: '28. General Contractual Provisions',
        body: [
          'Covers entire agreement, no waiver from delayed enforcement, restrictions on account/rights transfer without consent (subject to lawful business transfer/restructuring), severability of invalid/unenforceable terms, no partnership/agency/joint venture/employment creation, and interpretation/statutory amendment rules.',
        ],
      },
      {
        heading: '29. Governing Law and Jurisdiction',
        body: [
          'These Terms are governed by the laws of the Republic of South Africa. Subject to mandatory consumer rights and statutory jurisdiction, disputes may be brought before a competent South African court without depriving consumers of other lawful forums.',
        ],
      },
      {
        heading: '30. InkPDF Operator and Contact Information',
        body: [
          'Legal Name: Seabe Digital (Pty) Ltd | Registration Number: 2026/065440/07 | Country of Registration: Republic of South Africa.',
          'Website: https://inkpdf.co | Email: support@inkpdf.co | Billing: billing@inkpdf.co | Privacy: privacy@inkpdf.co.',
          'Physical Address & Address for Legal Service: 3 Le Saint Geran, Scrooby Street, Roodepoort, Johannesburg, 1724.',
        ],
      },
    ],
  },
  privacy: {
    title: 'Privacy Policy & POPIA Notice',
    subtitle: 'inkpdf.co • Effective 24 November 2026 • Last Updated: 24 November 2026',
    icon: ShieldCheck,
    sections: [
      {
        heading: '1. Introduction',
        body: [
          'This Privacy Policy and Protection of Personal Information Act (POPIA) Notice explains how InkPDF collects, uses, stores, protects, discloses, and deletes personal information across inkpdf.co, accounts, PDF tools, InkPDF Pro subscriptions, and support.',
          'Guided by data minimisation, transparency, and user control, InkPDF is designed to process PDF documents locally in your browser via WebAssembly (WASM) without uploading PDF document bytes to InkPDF servers for document inspection.',
        ],
      },
      {
        heading: '2. Our Commitment to POPIA',
        body: [
          'InkPDF operates with the intention of complying with the Protection of Personal Information Act 4 of 2013 (POPIA) and applicable South African privacy laws, supporting accountability, processing limitations, purpose specification, information quality, openness, security safeguards, data-subject participation, and security compromise notifications to affected parties and the Information Regulator where required by law.',
        ],
      },
      {
        heading: '3. Who Is Responsible for Your Information?',
        body: [
          'Responsible Party: InkPDF / the operator of inkpdf.co (Seabe Digital (Pty) Ltd).',
          'Website: https://inkpdf.co | Privacy & Data Requests: privacy@inkpdf.co | General Support: support@inkpdf.co | Billing Support: billing@inkpdf.co.',
          'Information Officer: To be identified by the operating entity and published here once formally appointed or confirmed.',
        ],
      },
      {
        heading: '4. Our Zero PDF Upload and Local Processing Design',
        body: [
          '4.1 Local document processing: Supported local tools open and process PDFs on your device via WASM/client-side technologies without uploading document bytes for inspection or retaining a server-side copy merely from using the tool.',
          '4.2 Documents and document contents: Under local processing, InkPDF does not ordinarily receive or store the PDF itself, extracted full text, pages/images, embedded personal data, form/signature contents within the PDF, or server-side copies of locally produced outputs.',
          '4.3 What zero upload means: Zero upload applies to PDF bytes/contents in supported local tools—account, subscription, usage, technical, and security data may still be processed, and any feature requiring cloud/external processing will be disclosed clearly before or when used.',
          '4.4 User responsibility: You remain responsible for your files and maintaining local backups since InkPDF cannot ordinarily recover locally lost, deleted, or corrupted files.',
        ],
      },
      {
        heading: '5. Personal Information We Collect',
        body: [
          '5.1 Account information: Email address, account ID, creation date, account status, authentication data, password hash (never readable plain text), preferences, subscription plan, and account security/verification records.',
          '5.2 Usage and quota information: Daily usage counters, tool usage events, feature access records, usage timestamps, 24-hour/rolling usage logs, quota status, plan entitlements, and abuse-prevention records.',
          '5.3 Subscription and billing information: For InkPDF Pro (R150.00 ZAR/month), subscription status, start/renewal/cancellation dates, billing period, amount, currency, payment/transaction references, provider responses, receipts/invoices, refund/dispute records—without storing full card numbers, CVVs, or banking passwords on InkPDF servers.',
          '5.4 Technical and security information: IP address, browser type/version, OS, device type, session IDs, auth events, login timestamps, error reports, security logs, performance data, and network/diagnostic requests.',
          '5.5 Customer support information: Email, account ID, support message contents, relevant billing/technical details, and correspondence (avoid sending passwords, full card details, or sensitive PDFs unless specifically requested via a secure channel).',
        ],
      },
      {
        heading: '6. Information We Do Not Intentionally Collect Through Local PDF Tools',
        body: [
          'Supported local PDF-processing tools are designed not to upload PDF document bytes for inspection, so we do not intend to collect full PDF contents, document text, images/pages, embedded personal/financial data, or confidential contracts/correspondence via those local tools. Any future feature requiring upload or cloud analysis will be disclosed beforehand.',
        ],
      },
      {
        heading: '7. Why We Process Personal Information',
        body: [
          'We process personal information for account creation and management, service delivery and performance, usage limits and service protection (such as the 3-op / 24h free quota), subscription administration, security and fraud prevention, and customer support and legal obligations.',
        ],
      },
      {
        heading: '8. Lawful Basis and Processing Conditions',
        body: [
          'We process personal information only where an appropriate POPIA condition or lawful basis applies, including service performance/contract, legal obligation, legitimate interests, or consent (which may be withdrawn without affecting prior lawful processing).',
        ],
      },
      {
        heading: '9. Cookies, Local Storage and Browser Technologies',
        body: [
          'We may use cookies, browser storage, session identifiers, and similar technologies for login sessions, preferences, essential functionality, usage quotas, security, and performance, and will disclose optional analytics/advertising/tracking technologies and controls where introduced.',
          '9.1 Essential technologies: Disabling essential cookies/storage may affect login, account access, or features.',
          '9.2 Browser storage and PDF processing: Local processing may use browser memory or temporary local storage distinct from server uploads; clear browser data/sessions on shared or public devices.',
          '9.3 Third-party cookies: Third-party tools/integrations may set technologies governed by their own privacy notices.',
        ],
      },
      {
        heading: '10. Third-Party Service Providers',
        body: [
          'InkPDF may use hosting/infrastructure, authentication, payment, email delivery, security/anti-fraud, performance/diagnostic, support, and database/backup providers under appropriate safeguards and purpose limitations, while some providers may act independently under their own privacy notices.',
        ],
      },
      {
        heading: '11. Disclosure of Personal Information',
        body: [
          'InkPDF does not sell users’ personal information as a business model. Limited disclosures may occur to authorised service providers, payment/support/security providers, where required or authorised by law, to establish/exercise/defend legal claims, or in a business transaction/restructuring with appropriate safeguards, while local PDF contents are not ordinarily transmitted to our servers.',
        ],
      },
      {
        heading: '12. International Transfers of Personal Information',
        body: [
          'Where service providers store or process account, technical, subscription, or support data outside South Africa, InkPDF seeks to ensure compliance with POPIA (including section 72) through adequate protection levels, binding safeguards, lawful basis, or consent/statutory conditions. Local PDF document contents are not ordinarily uploaded to servers.',
        ],
      },
      {
        heading: '13. Security Safeguards',
        body: [
          'InkPDF aims to maintain reasonable technical and organisational safeguards—including secure authentication, password hashing, access controls, encryption in transit where supported, hardened server configuration, limited admin access, monitoring, security logging, updates, backups, provider controls, and incident response—though absolute security cannot be guaranteed.',
        ],
      },
      {
        heading: '14. Security Compromises and Data Breaches',
        body: [
          'Upon becoming aware of a personal information security compromise, InkPDF will investigate, contain, protect systems, assess scope and harm, restore integrity, identify affected data/individuals, apply corrective measures, and notify affected data subjects and the Information Regulator as soon as reasonably possible where required by POPIA.',
        ],
      },
      {
        heading: '15. Data Retention',
        body: [
          'Data is retained only as long as reasonably necessary for its purpose and legal/accounting/operational needs: 15.1 Account records while active and for a reasonable period thereafter; 15.2 Usage records for 24-hour quota enforcement and abuse prevention, then deleted or minimised; 15.3 Subscription/billing records as needed for tax, accounting, payment, or dispute obligations; 15.4 Security logs for a reasonable incident-prevention period; and 15.5 Backups until rotated, overwritten, or securely deleted.',
        ],
      },
      {
        heading: '16. Account Deletion and Right to Erasure',
        body: [
          '16.1 Account deletion process: You may initiate deletion under Settings to disable/close the account, remove active account records where appropriate, delete/de-identify unneeded usage logs, remove appropriate subscription account references, and revoke sessions.',
          '16.2 Erasure confirmation: After completion, InkPDF aims to provide a confirmation detailing deletion status and any legally/lawfully retained categories.',
          '16.3 What may remain: Limited records may remain where required for tax/accounting, payment/transaction records, fraud/abuse prevention, dispute resolution, legal claims, regulatory compliance, or minimal security needs.',
          '16.4 Subscription cancellation and deletion: Account deletion and subscription cancellation are separate unless expressly confirmed otherwise—verify your InkPDF Pro subscription is cancelled before deleting your account.',
        ],
      },
      {
        heading: '17. POPIA Section 24: Correction and Deletion Rights',
        body: [
          'Under section 24 of POPIA, you may request correction or deletion of personal information that is inaccurate, irrelevant, excessive, out of date, incomplete, misleading, or unlawfully obtained, or destruction/deletion of records InkPDF is no longer authorised to retain, by emailing privacy@inkpdf.co with account details and what to correct or delete.',
        ],
      },
      {
        heading: '18. Other Data-Subject Rights',
        body: [
          'Subject to POPIA and applicable law, you may request confirmation of held personal information, access to your personal information, correction/deletion, objection to permitted processing, consent withdrawal, details of third-party disclosures as provided by law, and complaints to the Information Regulator, subject to reasonable identity verification.',
        ],
      },
      {
        heading: '19. How to Exercise Your Privacy Rights',
        body: [
          'Email privacy@inkpdf.co with a clear subject line (such as “POPIA Access Request”, “POPIA Correction Request”, “POPIA Deletion Request”, “Account Erasure Request”, “Privacy Complaint”, or “Consent Withdrawal”), your InkPDF account email, and a clear request description. InkPDF will respond within applicable legal timeframes.',
        ],
      },
      {
        heading: '20. Complaints to the Information Regulator',
        body: [
          'You may contact privacy@inkpdf.co first to resolve a concern and also have the right to lodge a complaint with the Information Regulator of South Africa (https://inforegulator.org.za).',
        ],
      },
      {
        heading: '21. Children’s Privacy',
        body: [
          'InkPDF is not intentionally designed to collect children’s personal information without lawful basis, authorisation, or safeguards; parents/guardians or users with concerns may contact privacy@inkpdf.co.',
        ],
      },
      {
        heading: '22. Marketing and Service Communications',
        body: [
          'Essential service communications (registration, verification, password resets, subscription activation, billing/receipts, cancellation confirmations, security notices, service changes, legal/policy updates, support) may be sent to administer the service, while direct marketing follows applicable law and opt-out controls.',
        ],
      },
      {
        heading: '23. Automated Processing and Usage Controls',
        body: [
          'Automated systems count usage, enforce daily limits, determine entitlements, detect unusual access patterns, prevent fraud/abuse, and apply security restrictions; you may contact privacy@inkpdf.co or support@inkpdf.co if an automated outcome materially affects your access or rights under applicable law.',
        ],
      },
      {
        heading: '24. Changes to This Privacy Policy',
        body: [
          'Updates are published on inkpdf.co with the effective date, with appropriate notice and consent where legally required for material changes affecting personal information processing.',
        ],
      },
      {
        heading: '25. Contact InkPDF',
        body: [
          'Privacy & POPIA Requests: privacy@inkpdf.co | General Support: support@inkpdf.co | Billing: billing@inkpdf.co | Website: https://inkpdf.co.',
        ],
      },
      {
        heading: '26. Final Privacy Commitment',
        body: [
          'Supported local PDF tools keep document bytes on your device while InkPDF processes only the limited account, usage, subscription, and technical data reasonably needed to run and protect the service in line with POPIA.',
        ],
      },
    ],
  },
  refunds: {
    title: 'Refund, Cancellation & Billing Policy',
    subtitle: 'inkpdf.co • Effective 24 November 2026 • Subscription: InkPDF Pro — R150.00 ZAR per month',
    icon: RotateCcw,
    sections: [
      {
        heading: '1. Introduction',
        body: [
          'This policy covers how customers cancel InkPDF Pro subscriptions, request refunds, report billing errors, or resolve payment issues across digital PDF tools and subscription features, alongside our Terms of Service and Privacy Policy and without limiting non-excludable South African consumer rights.',
        ],
      },
      {
        heading: '2. InkPDF Pro Subscription',
        body: [
          'InkPDF Pro is R150.00 ZAR per month, billed automatically every 30 days (or the recurring interval shown at checkout) until cancelled or terminated, with any applicable taxes or fees disclosed before payment.',
        ],
      },
      {
        heading: '3. Cancelling Your Subscription',
        body: [
          '3.1 Cancellation at any time: Cancel anytime via the Billing tab in your InkPDF account to stop future recurring renewals once processed.',
          '3.2 Access after cancellation: Pro access continues until the end of your current paid 30-day billing period without a refund for unused days, renewals stop, and your account may revert to the free plan when the period ends.',
          '3.3 Cancellation confirmation: Retain your confirmation or email billing@inkpdf.co with your account email and issue details if unable to cancel in the Billing tab.',
          '3.4 Cancellation and account deletion: Cancelling a subscription does not automatically delete your account, and deleting an account does not necessarily cancel an external payment-provider subscription unless cancelled separately.',
        ],
      },
      {
        heading: '4. Refunds for Recurring Subscription Charges',
        body: [
          '4.1 General refund position: Recurring InkPDF Pro charges are generally non-refundable once a billing cycle starts because digital subscription access is provided during the paid period.',
          '4.2 Exceptions: Refunds may be considered or required for duplicate subscription payments, billing errors resulting in an incorrect charge, confirmed unauthorised payments, charges after a valid cancellation took effect, material failure by InkPDF to provide the paid service, statutory consumer-protection requirements, or other exceptional circumstances assessed fairly.',
          '4.3 No automatic partial refunds: Unless required by law or approved by InkPDF, there are no automatic partial refunds for unused days, non-use, change of mind outside statutory/cooling-off periods, or no longer needing the subscription.',
        ],
      },
      {
        heading: '5. Duplicate and Erroneous Charges',
        body: [
          'Report duplicate or erroneous charges to billing@inkpdf.co (ideally within 7 days of the transaction date) with your account email, charge date, amount charged, payment/transaction reference, brief explanation, and supporting confirmation—never full card numbers, PINs, or banking passwords. Confirmed duplicate or miscalculated charges will be investigated and addressed appropriately without extinguishing statutory rights.',
        ],
      },
      {
        heading: '6. Accidental Purchases and Unintended Subscriptions',
        body: [
          'Review subscription details, account info, and amounts before checkout; if an accidental purchase or wrong-account subscription occurs, contact billing@inkpdf.co promptly so InkPDF can review activation, feature access, accidental nature, cooling-off rules, and any applicable refund entitlement.',
        ],
      },
      {
        heading: '7. Statutory Consumer Rights and Cooling-Off Periods',
        body: [
          'Applicable rights under the Electronic Communications and Transactions Act 25 of 2002 and Consumer Protection Act 68 of 2008 take precedence over inconsistent policy restrictions; contact billing@inkpdf.co with the basis of any statutory cooling-off or refund request.',
        ],
      },
      {
        heading: '8. Payment Failures and Subscription Renewal',
        body: [
          'Failed recurring payments may be retried where permitted, require payment-method updates, or result in temporary suspension/downgrade of Pro access, while valid cancellations prevent further renewals (report post-cancellation charges to billing@inkpdf.co).',
        ],
      },
      {
        heading: '9. Service Availability and Technical Issues',
        body: [
          'Temporary interruptions may occur from maintenance, upgrades, hosting/connectivity/third-party issues, security incidents, or software errors. Share issue details, feature, time, browser/OS/device, and non-sensitive error info/screenshots with support; material service failures preventing paid delivery may receive remedies such as restoration, fixes, extensions, or refunds where justified or legally required.',
        ],
      },
      {
        heading: '10. Refund Request Procedure',
        body: [
          'Email billing@inkpdf.co with subject “Refund Request — InkPDF Pro”, your account email, payment date, amount paid, payment reference (if available), reason, and supporting details (no full card or banking credentials). InkPDF aims to acknowledge and provide an initial response ordinarily within 5 business days, longer for complex or payment-provider investigations.',
        ],
      },
      {
        heading: '11. Refund Approval and Processing',
        body: [
          'Approved ZAR refunds are issued in ZAR to the original payment method where reasonably possible and typically reflect within 3 to 7 business days (estimated; subject to banks/providers/currency conversion or verification if the original payment method is unavailable).',
        ],
      },
      {
        heading: '12. Chargebacks and Payment Disputes',
        body: [
          'Contact billing@inkpdf.co to resolve billing concerns, while retaining your right to approach your bank/card issuer/payment provider. InkPDF may share relevant transaction/subscription records during investigations, suspend/restrict disputed subscriptions pending resolution, and act against fraudulent or knowingly false disputes.',
        ],
      },
      {
        heading: '13. Subscription Price Changes',
        body: [
          'InkPDF Pro is R150.00 ZAR/month; future price changes will be communicated in advance, will not retrospectively alter completed charges, and allow cancellation before the revised price takes effect.',
        ],
      },
      {
        heading: '14. Promotional Offers and Discounted Subscriptions',
        body: [
          'Promotions, trials, discounts, or special pricing may carry disclosed terms and cancellation/refund conditions while remaining subject to this policy and applicable law.',
        ],
      },
      {
        heading: '15. Free Plan and Non-Paid Services',
        body: [
          'Free features do not ordinarily involve subscription payments or subscription refunds; report any unexpected charge on a free plan to billing@inkpdf.co.',
        ],
      },
      {
        heading: '16. Account Suspension or Termination',
        body: [
          'Suspension or termination for serious/repeated misuse, fraud, unlawful activity, security threats, payment abuse, or material breach does not automatically confer a refund, though statutory rights, circumstances, or material service failure by InkPDF will be assessed.',
        ],
      },
      {
        heading: '17. Complaints and Escalation',
        body: [
          'Request further review from billing@inkpdf.co with your original request reference and reasons, without waiving rights to approach a consumer protection body, regulator, payment provider, or court.',
        ],
      },
      {
        heading: '18. Policy Amendments',
        body: [
          'Updated versions are published on inkpdf.co with their effective date, will not retrospectively remove accrued refund/cancellation rights, and will include advance notice of material changes where required.',
        ],
      },
      {
        heading: '19. Contact Information',
        body: [
          'InkPDF Billing Support: billing@inkpdf.co | Website: https://inkpdf.co (include your InkPDF account email and payment reference).',
        ],
      },
      {
        heading: '20. Final Statement',
        body: [
          'You may cancel InkPDF Pro anytime, retain paid access through the end of the billing period, and avoid future recurring charges once cancellation takes effect, with recurring charges generally non-refundable once a billing cycle starts except as stated above or by law.',
        ],
      },
    ],
  },
};

export default function LegalPage({ docType = 'terms', onBack }) {
  const doc = POLICIES[docType] || POLICIES.terms;
  const Icon = doc.icon;
  const [expandAll, setExpandAll] = useState(true);
  const [openSections, setOpenSections] = useState({});

  const isSectionOpen = (idx) => {
    if (openSections[idx] !== undefined) return openSections[idx];
    return expandAll;
  };

  const toggleSection = (idx) => {
    setOpenSections((prev) => ({
      ...prev,
      [idx]: !isSectionOpen(idx),
    }));
  };

  const handleToggleAll = () => {
    const next = !expandAll;
    setExpandAll(next);
    setOpenSections({});
  };

  return (
    <div className="w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl space-y-6">
      <div className="flex flex-wrap items-center justify-between pb-4 border-b border-slate-200 gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-200">
            <Icon className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-slate-900">{doc.title}</h2>
            <p className="text-xs text-slate-500">{doc.subtitle}</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleToggleAll}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 rounded-lg text-xs font-semibold transition"
          >
            {expandAll ? 'Collapse All' : 'Expand All'}
          </button>

          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-lg text-xs font-semibold transition shadow-sm"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to InkPDF</span>
          </button>
        </div>
      </div>

      <div className="space-y-3">
        {doc.sections.map((sec, idx) => {
          const open = isSectionOpen(idx);
          return (
            <div key={sec.heading} className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <button
                type="button"
                onClick={() => toggleSection(idx)}
                className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-slate-50 transition gap-3"
              >
                <h3 className="text-sm font-bold text-indigo-900">{sec.heading}</h3>
                {open ? (
                  <ChevronUp className="w-4 h-4 text-slate-400 flex-shrink-0" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-slate-400 flex-shrink-0" />
                )}
              </button>

              {open && (
                <div className="px-4 pb-4 space-y-2 border-t border-slate-100 pt-3">
                  {sec.body.map((paragraph, pIdx) => (
                    <p key={pIdx} className="text-sm text-slate-600 leading-relaxed">
                      {paragraph}
                    </p>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="pt-3 border-t border-slate-200 flex flex-wrap items-center justify-between text-xs text-slate-500 gap-2">
        <span>Operator: Seabe Digital (Pty) Ltd (2026/065440/07) • South Africa</span>
        <span>support@inkpdf.co • billing@inkpdf.co • privacy@inkpdf.co</span>
      </div>
    </div>
  );
}