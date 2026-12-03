/** Mocks config/networks/mainnet.json as it stood before the 4 December 2026 deployment, to test the gate. */
function mockUndeployedMainnetForQuasar() {
  const real = jest.requireActual("@/config/networks/mainnet.json") as { programs: Record<string, string> };
  jest.doMock("@/config/networks/mainnet.json", () => ({
    __esModule: true,
    default: { ...real, programs: { ...real.programs, mainnetDeploymentStatusNote: "not_deployed" } },
  }));
}

describe("Quasar demo program target config", () => {
  const originalEnv = process.env;
  const QUASAR_PROGRAM_ID = "VYCbMszux9seLK2aXFZMECMBFURvfuJLXsXPmJS5igW";
  const QUASAR_REGISTRY_PROGRAM_ID = "Xk7jczJZ1HHJZuE1ZUWDqFmowxYhnom7mWzrNSGf9FU";
  const QUASAR_REPUTATION_PROGRAM_ID = "nb9rLVjoHMibsgfRGgKuPqm6M8GVcH9r6bYNfg7Yiy6";
  const QUASAR_ATTESTATION_PROGRAM_ID = "CRGsWWkptdxsH6N6aWAyahLbuMsT58yM624EopEsv1Ex";
  const LEGACY_ANCHOR_PROGRAM_ID = "DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu";
  // config/networks/mainnet.json names the V1 release id (the same id as devnet). It records the 4 December 2026
  // deployment; the blocked-mainnet tests below mock it back to not_deployed to test the gate.
  const MAINNET_PLACEHOLDER_PROGRAM_ID = "DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu";

  beforeEach(() => {
    jest.dontMock("@/config/networks/mainnet.json");
    jest.resetModules();
    process.env = { ...originalEnv };
    delete process.env.NETWORK_PROFILE;
    delete process.env.NEXT_PUBLIC_NETWORK_PROFILE;
    delete process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET;
    delete process.env.HACKATHON_DEMO_TARGET;
    delete process.env.DEMO_PROGRAM_TARGET;
    delete process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID;
    delete process.env.DEMO_ESCROW_PROGRAM_ID;
    delete process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID;
    delete process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID;
    delete process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID;
    delete process.env.ALLOW_UNSAFE_ESCROW_OVERRIDE;
    delete process.env.NEXT_PUBLIC_ALLOW_UNSAFE_ESCROW_OVERRIDE;
    delete process.env.NEXT_PUBLIC_BUILD_ALLOW_UNSAFE_ESCROW_OVERRIDE;
    delete process.env.NEXT_PUBLIC_RPC_ENDPOINT;
    delete process.env.NEXT_PUBLIC_RPC_URL;
    delete process.env.DEMO_DEVNET_RPC;
    delete process.env.NEXT_PUBLIC_RPC_WS_ENDPOINT;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("keeps the legacy Anchor program as the default until Quasar target is explicit", async () => {
    process.env.NETWORK_PROFILE = "devnet";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.framework).toBe("anchor");
    expect(profile.programs.escrowProgramId).toBe(LEGACY_ANCHOR_PROGRAM_ID);
    expect(profile.programs.deploymentStatus).toBe("devnet-deployed");
  });

  it("labels the local Surfpool profile as local-only", async () => {
    process.env.NETWORK_PROFILE = "surfpool";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.deploymentStatus).toBe("local-only");
  });

  it("uses the Quasar deployment inventory in hackathon demo mode", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { ESCROW_PROGRAM_ID, PROGRAM_TARGET, PROGRAM_FRAMEWORK, PROGRAM_COMPATIBILITY, PROGRAM_SUBMISSION_READY, PROGRAM_KNOWN_GAPS } = await import("@/lib/program");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("quasar");
    expect(profile.programs.framework).toBe("quasar");
    expect(profile.programs.escrowProgramId).toBe(QUASAR_PROGRAM_ID);
    expect(profile.programs.escrowProgramId).not.toBe(LEGACY_ANCHOR_PROGRAM_ID);
    expect(ESCROW_PROGRAM_ID.toBase58()).toBe(QUASAR_PROGRAM_ID);
    expect(PROGRAM_TARGET).toBe("quasar");
    expect(PROGRAM_FRAMEWORK).toBe("quasar");
    expect(PROGRAM_COMPATIBILITY).toBe("quasar-layout-unverified");
    expect(PROGRAM_SUBMISSION_READY).toBe(false);
    expect(PROGRAM_KNOWN_GAPS.length).toBeGreaterThan(0);
    expect(profile.programs.blocked?.target).toBe("quasar");
    expect(profile.programs.deploymentStatus).toBe("devnet-deployed");
  });

  it("refuses a Quasar surfpool request without four explicit valid local program IDs", async () => {
    process.env.NETWORK_PROFILE = "surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.escrowProgramId).not.toBe(QUASAR_PROGRAM_ID);
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.deploymentStatus).toBe("local-only");
    expect(profile.programs.blocked?.target).toBe("quasar");
    expect(profile.programs.blocked?.cause).toBe("local-configuration");
    expect(profile.programs.knownGaps.join(" ")).toMatch(
      /four distinct valid local program IDs.*missing escrow, registry, reputation, attestation program ids/,
    );
  });

  it("tells a local-surfpool operator to supply the missing local ID rather than to run the lane they are on", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_RPC_ENDPOINT = "http://127.0.0.1:39999";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;

    const { describeBlockedProgramTarget, getNetworkProfile } = await import("@/lib/config/network");
    const refusal = describeBlockedProgramTarget(getNetworkProfile());

    expect(refusal).toContain("local configuration supplied for this run is incomplete");
    expect(refusal).toContain("missing attestation program id");
    expect(refusal).toContain("NEXT_PUBLIC_ATTESTATION_PROGRAM_ID");
    expect(refusal).not.toContain("recorded deployment is not usable");
    expect(refusal).not.toContain("test:surfpool:quasar-critical");
  });

  it("refuses local-surfpool Quasar pointed at a live cluster even with four valid local program IDs", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_RPC_ENDPOINT = "https://api.devnet.solana.com";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
    process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

    const { assertQuasarProgramTargetUsable, getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.blocked?.cause).toBe("local-configuration");
    expect(profile.programs.knownGaps.join(" ")).toContain("non-loopback NEXT_PUBLIC_RPC_ENDPOINT");
    expect(() => assertQuasarProgramTargetUsable(profile)).toThrow(/non-loopback NEXT_PUBLIC_RPC_ENDPOINT/);
  });

  it("names the environment variable that actually supplied the non-loopback endpoint", async () => {
    for (const key of ["NEXT_PUBLIC_RPC_ENDPOINT", "NEXT_PUBLIC_RPC_URL", "DEMO_DEVNET_RPC"]) {
      jest.resetModules();
      delete process.env.NEXT_PUBLIC_RPC_ENDPOINT;
      delete process.env.NEXT_PUBLIC_RPC_URL;
      delete process.env.DEMO_DEVNET_RPC;

      process.env.NETWORK_PROFILE = "local-surfpool";
      process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
      process.env[key] = "https://api.devnet.solana.com";
      process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
      process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
      process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
      process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

      const { assertQuasarProgramTargetUsable, getNetworkProfile } = await import("@/lib/config/network");
      const profile = getNetworkProfile();

      expect(profile.programs.target).toBe("legacy-anchor");
      expect(profile.programs.knownGaps.join(" ")).toContain(`non-loopback ${key}`);
      expect(() => assertQuasarProgramTargetUsable(profile)).toThrow(new RegExp(`non-loopback ${key}`));

      for (const unset of ["NEXT_PUBLIC_RPC_ENDPOINT", "NEXT_PUBLIC_RPC_URL", "DEMO_DEVNET_RPC"].filter((other) => other !== key)) {
        expect(profile.programs.knownGaps.join(" ")).not.toContain(`non-loopback ${unset}`);
      }
    }
  });

  it("refuses local-surfpool Quasar when only the websocket endpoint leaves loopback", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_RPC_ENDPOINT = "http://127.0.0.1:39999";
    process.env.NEXT_PUBLIC_RPC_WS_ENDPOINT = "wss://api.devnet.solana.com";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
    process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.blocked?.cause).toBe("local-configuration");
    expect(profile.programs.knownGaps.join(" ")).toContain("non-loopback NEXT_PUBLIC_RPC_WS_ENDPOINT");
  });

  it("accepts every loopback spelling for a complete local-surfpool Quasar configuration", async () => {
    const loopbackEndpoints = [
      ["http://127.0.0.1:39999", "ws://127.0.0.1:40000"],
      ["http://localhost:39999", "ws://localhost:40000"],
      ["http://[::1]:39999", "ws://[::1]:40000"],
      ["http://127.9.9.9:39999", "ws://127.0.0.2:40000"],
    ] as const;

    for (const [rpcHttp, rpcWs] of loopbackEndpoints) {
      jest.resetModules();
      process.env.NETWORK_PROFILE = "local-surfpool";
      process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
      process.env.NEXT_PUBLIC_RPC_ENDPOINT = rpcHttp;
      process.env.NEXT_PUBLIC_RPC_WS_ENDPOINT = rpcWs;
      process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
      process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
      process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
      process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

      const { getNetworkProfile } = await import("@/lib/config/network");
      const profile = getNetworkProfile();

      expect(profile.programs.target).toBe("quasar");
      expect(profile.programs.blocked).toBeUndefined();
    }
  });

  it("refuses hosts that only look like loopback, wrong schemes, and endpoints carrying credentials", async () => {
    const deceptiveEndpoints = [
      "https://127.0.0.1:39999",
      "ws://127.0.0.1:39999",
      "http://127.0.0.1.attacker.example:39999",
      "http://localhost.attacker.example:39999",
      "http://user:secret@127.0.0.1:39999",
      "http://[::ffff:127.0.0.1]:39999",
      "http://0.0.0.0:39999",
      "not-a-url",
    ];

    for (const rpcHttp of deceptiveEndpoints) {
      jest.resetModules();
      process.env.NETWORK_PROFILE = "local-surfpool";
      process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
      process.env.NEXT_PUBLIC_RPC_ENDPOINT = rpcHttp;
      process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
      process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
      process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
      process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

      const { getNetworkProfile } = await import("@/lib/config/network");
      const profile = getNetworkProfile();

      expect(profile.programs.target).toBe("legacy-anchor");
      expect(profile.programs.blocked?.cause).toBe("local-configuration");
    }
  });

  it("refuses websocket endpoints that are loopback but use the HTTP scheme", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_RPC_ENDPOINT = "http://127.0.0.1:39999";
    process.env.NEXT_PUBLIC_RPC_WS_ENDPOINT = "http://127.0.0.1:40000";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
    process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.blocked?.cause).toBe("local-configuration");
    expect(profile.programs.knownGaps.join(" ")).toContain("non-loopback NEXT_PUBLIC_RPC_WS_ENDPOINT");
  });

  it("keeps the recorded-deployment wording and lane pointer for the blocked devnet deployment", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { describeBlockedProgramTarget, getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();
    const refusal = describeBlockedProgramTarget(profile);

    expect(profile.programs.blocked?.cause).toBe("recorded-deployment");
    expect(refusal).toContain("recorded deployment is not usable");
    expect(refusal).toContain("test:surfpool:quasar-critical");
  });

  it("keeps local-surfpool Quasar explicit when all four local program IDs are valid", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_RPC_ENDPOINT = "http://127.0.0.1:39999";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = QUASAR_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = QUASAR_REGISTRY_PROGRAM_ID;
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = QUASAR_REPUTATION_PROGRAM_ID;
    process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = QUASAR_ATTESTATION_PROGRAM_ID;

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { ESCROW_PROGRAM_ID, REGISTRY_PROGRAM_ID, REPUTATION_PROGRAM_ID, ATTESTATION_PROGRAM_ID, PROGRAM_TARGET, PROGRAM_SUBMISSION_READY } = await import("@/lib/program");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("quasar");
    expect(profile.programs.blocked).toBeUndefined();
    expect(profile.programs.submissionReady).toBe(true);
    expect(profile.programs.escrowProgramId).toBe(QUASAR_PROGRAM_ID);
    expect(profile.programs.registryProgramId).toBe(QUASAR_REGISTRY_PROGRAM_ID);
    expect(profile.programs.reputationProgramId).toBe(QUASAR_REPUTATION_PROGRAM_ID);
    expect(profile.programs.attestationProgramId).toBe(QUASAR_ATTESTATION_PROGRAM_ID);
    expect(ESCROW_PROGRAM_ID.toBase58()).toBe(QUASAR_PROGRAM_ID);
    expect(REGISTRY_PROGRAM_ID.toBase58()).toBe(QUASAR_REGISTRY_PROGRAM_ID);
    expect(REPUTATION_PROGRAM_ID.toBase58()).toBe(QUASAR_REPUTATION_PROGRAM_ID);
    expect(ATTESTATION_PROGRAM_ID.toBase58()).toBe(QUASAR_ATTESTATION_PROGRAM_ID);
    expect(PROGRAM_TARGET).toBe("quasar");
    expect(PROGRAM_SUBMISSION_READY).toBe(true);
  });

  it("keeps the whole app loadable for the surfpool + quasar env the repo ships", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { PROGRAM_TARGET, PROGRAM_SUBMISSION_READY } = await import("@/lib/program");

    expect(PROGRAM_TARGET).toBe("legacy-anchor");
    expect(PROGRAM_SUBMISSION_READY).toBe(false);
  });

  it("surfaces the deployed-program limitations on the devnet Quasar target", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { PROGRAM_KNOWN_GAPS, PROGRAM_KNOWN_LIMITATIONS, PROGRAM_SUBMISSION_READY } = await import("@/lib/program");

    expect(PROGRAM_SUBMISSION_READY).toBe(false);
    expect(PROGRAM_KNOWN_GAPS.join(" ")).toMatch(/pre-binding layout/);
    expect(PROGRAM_KNOWN_LIMITATIONS.join(" ")).toMatch(/gated off/);
    expect(PROGRAM_KNOWN_LIMITATIONS.join(" ")).toMatch(/Quasar remains experimental/);
  });

  it("keeps the disclosed ABI byte counts equal to the payloads the client actually encodes", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { PROGRAM_KNOWN_GAPS } = await import("@/lib/program");
    const {
      buildQuasarAttestQualityData,
      buildQuasarCommitRatingData,
      buildQuasarRevealRatingData,
    } = await import("@/lib/quasar/instruction-builders");

    // The ABI-mismatch gap is a public disclosure record: it names one byte count per instruction
    // for the layout the client encodes and one for the layout the recorded devnet programs
    // expect. Normalize both sides of that sentence into a model instead of matching prose.
    const abiGap = PROGRAM_KNOWN_GAPS.find((gap) => gap.includes("Client/deployment ABI mismatch"));
    expect(abiGap).toBeDefined();
    const disclosedSizes = (clause: string) =>
      Object.fromEntries(
        Array.from(clause.matchAll(/(commit|reveal|attest) (\d+) bytes/g)).map(([, name, size]) => [
          name,
          Number(size),
        ]),
      );
    const [postBindingClause, preBindingClause] = abiGap!.split("while these devnet programs");
    expect(preBindingClause).toBeDefined();

    // Post-binding: derived by executing the builders the client ships.
    const commitment = new Uint8Array(32).fill(7);
    const salt = new Uint8Array(32).fill(9);
    const scores = Uint8Array.from([1, 2, 3, 4, 5]);
    expect(disclosedSizes(postBindingClause)).toEqual({
      commit: buildQuasarCommitRatingData(commitment, 0).length,
      reveal: buildQuasarRevealRatingData(5, salt).length,
      attest: buildQuasarAttestQualityData(scores).length,
    });

    // Pre-binding: derived from the field layout the recorded devnet programs accepted, which
    // carried a caller-supplied 16-byte job_id plus the party pubkeys commit and attest passed in.
    const DISCRIMINATOR = 1;
    const JOB_ID = 16;
    const PUBKEY = 32;
    expect(disclosedSizes(preBindingClause)).toEqual({
      commit: DISCRIMINATOR + JOB_ID + PUBKEY /* commitment */ + 1 /* role */ + PUBKEY + PUBKEY,
      reveal: DISCRIMINATOR + JOB_ID + 1 /* score */ + PUBKEY /* salt */,
      attest: DISCRIMINATOR + JOB_ID + 5 /* scores */ + PUBKEY /* specialist_pk */,
    });
  });

  it("marks the mainnet placeholder as not submission-ready", async () => {
    mockUndeployedMainnetForQuasar();
    process.env.NETWORK_PROFILE = "mainnet";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.deploymentStatus).toBe("mainnet-not-deployed");
    expect(profile.programs.activationGate).toBe("external_audit_and_mainnet_deployment_required");
    expect(profile.programs.knownGaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/No audited mainnet program deployment is registered/),
      ]),
    );
  });

  it("refuses a Quasar mainnet request by staying blocked instead of crashing module init", async () => {
    mockUndeployedMainnetForQuasar();
    process.env.NETWORK_PROFILE = "mainnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.target).toBe("legacy-anchor");
    expect(profile.programs.escrowProgramId).not.toBe(QUASAR_PROGRAM_ID);
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.deploymentStatus).toBe("mainnet-not-deployed");
    expect(profile.programs.activationGate).toBe("external_audit_and_mainnet_deployment_required");
    expect(profile.programs.knownGaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Quasar program target was requested for mainnet.*request is refused/),
      ]),
    );
  });

  it("aliases every program id to the single placeholder program on the blocked mainnet profile", async () => {
    mockUndeployedMainnetForQuasar();
    process.env.NETWORK_PROFILE = "mainnet";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { ESCROW_PROGRAM_ID, REGISTRY_PROGRAM_ID, REPUTATION_PROGRAM_ID, ATTESTATION_PROGRAM_ID } = await import(
      "@/lib/program"
    );
    const profile = getNetworkProfile();

    expect(profile.programs.escrowProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(profile.programs.registryProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(profile.programs.reputationProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(profile.programs.attestationProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(REGISTRY_PROGRAM_ID.toBase58()).toBe(ESCROW_PROGRAM_ID.toBase58());
    expect(REPUTATION_PROGRAM_ID.toBase58()).toBe(ESCROW_PROGRAM_ID.toBase58());
    expect(ATTESTATION_PROGRAM_ID.toBase58()).toBe(ESCROW_PROGRAM_ID.toBase58());
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.knownGaps.join(" ")).toMatch(/names the V1 release id but records it as not deployed/);
    expect(profile.programs.knownGaps.join(" ")).toMatch(
      /No distinct mainnet id is configured for registry, reputation and attestation, so they alias to the escrow program id/,
    );
  });

  it("ignores per-program overrides on mainnet and keeps the registered (placeholder) set", async () => {
    mockUndeployedMainnetForQuasar();
    // Mainnet fence (audit S2-claude-01): program ids come from config/networks/mainnet.json only.
    process.env.NETWORK_PROFILE = "mainnet";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = "EscrowMainnet1111111111111111111111111111111";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryMainnet1111111111111111111111111111";
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = "ReputationMainnet11111111111111111111111111";
    process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = "AttestationMainnet1111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { ESCROW_PROGRAM_ID, REGISTRY_PROGRAM_ID } = await import("@/lib/program");
    const profile = getNetworkProfile();
    const gaps = profile.programs.knownGaps.join(" ");

    expect(profile.programs.escrowProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(profile.programs.registryProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(ESCROW_PROGRAM_ID.toBase58()).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(REGISTRY_PROGRAM_ID.toBase58()).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(gaps).toMatch(/escrow, registry, reputation, attestation program id overrides do not match the registered mainnet program set/);
    expect(gaps).toMatch(/records it as not deployed/);
    expect(gaps).not.toMatch(/EscrowMainnet/);
    expect(profile.programs.submissionReady).toBe(false);
  });

  it("rejects a malformed program id override instead of crashing lib/program at module scope", async () => {
    process.env.NETWORK_PROFILE = "mainnet";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryMainnet11111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { REGISTRY_PROGRAM_ID, PROGRAM_SUBMISSION_READY, PROGRAM_KNOWN_GAPS } = await import("@/lib/program");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(REGISTRY_PROGRAM_ID.toBase58()).toBe(MAINNET_PLACEHOLDER_PROGRAM_ID);
    expect(PROGRAM_SUBMISSION_READY).toBe(false);
    expect(PROGRAM_KNOWN_GAPS.join(" ")).toMatch(
      /registry program id override is not a valid 32-byte base58 Solana address/,
    );
  });

  it("explains a rejected devnet override without contradicting the resolved program set", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryMainnet11111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe(QUASAR_REGISTRY_PROGRAM_ID);
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.submissionReadyReason).toMatch(
      /the registered program id is used instead, so the configured override is not in effect/,
    );
    expect(profile.programs.submissionReadyReason).not.toMatch(/resolved program set is not the configured one/);
    expect(profile.programs.knownGaps.join(" ")).toMatch(/it was ignored and the registered program id is used/);
  });

  it("rejects a non-base58 override on the local-surfpool profile and stays loadable", async () => {
    process.env.NETWORK_PROFILE = "local-surfpool";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = "EscrowLocal000000000000000000000000000000000";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { ESCROW_PROGRAM_ID, PROGRAM_SUBMISSION_READY } = await import("@/lib/program");
    const registered = getNetworkProfile().programs.escrowProgramId;

    expect(ESCROW_PROGRAM_ID.toBase58()).toBe(registered);
    expect(PROGRAM_SUBMISSION_READY).toBe(false);
  });

  it("keeps a valid devnet override applied on both sides via the immutable build unsafe flag", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_BUILD_ALLOW_UNSAFE_ESCROW_OVERRIDE = "true";
    process.env.NEXT_PUBLIC_ALLOW_UNSAFE_ESCROW_OVERRIDE = "false";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryLoca1111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const { REGISTRY_PROGRAM_ID } = await import("@/lib/program");

    expect(getNetworkProfile().programs.registryProgramId).toBe("RegistryLoca1111111111111111111111111111111");
    expect(REGISTRY_PROGRAM_ID.toBase58()).toBe("RegistryLoca1111111111111111111111111111111");
  });

  it("ignores per-program overrides on the devnet legacy-Anchor profile without the unsafe flag", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryHijack11111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe(LEGACY_ANCHOR_PROGRAM_ID);
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.knownGaps.join(" ")).toMatch(/registry program id override does not match/);
  });

  it("discloses and blocks a discarded well-formed devnet override without exposing its value", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryLoca1111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe(QUASAR_REGISTRY_PROGRAM_ID);
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.submissionReadyReason).toMatch(/program id override was supplied for registry/);
    expect(profile.programs.knownGaps.join(" ")).toMatch(
      /registry program id override does not match the registered devnet program set/,
    );
    expect(profile.programs.knownGaps.join(" ")).not.toContain("RegistryLoca1111111111111111111111111111111");
  });

  it("names every discarded override on the legacy-Anchor devnet profile", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryHijack11111111111111111111111111111";
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = "ReputationHijack111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe(LEGACY_ANCHOR_PROGRAM_ID);
    expect(profile.programs.reputationProgramId).toBe(LEGACY_ANCHOR_PROGRAM_ID);
    expect(profile.programs.submissionReady).toBe(false);
    expect(profile.programs.submissionReadyReason).toMatch(/registry, reputation/);
    expect(profile.programs.knownGaps.join(" ")).toMatch(/registry, reputation program id overrides do not match/);
  });

  it("records no discarded-override gap when the unsafe flag lets the override through", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.ALLOW_UNSAFE_ESCROW_OVERRIDE = "true";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryLoca1111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe("RegistryLoca1111111111111111111111111111111");
    expect(profile.programs.knownGaps.join(" ")).not.toMatch(/match the registered devnet program set/);
  });

  it("refuses to repoint the registered Quasar devnet program set via a stray override", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryHijack11111111111111111111111111111";
    process.env.NEXT_PUBLIC_REPUTATION_PROGRAM_ID = "ReputationHijack111111111111111111111111111";
    process.env.NEXT_PUBLIC_ATTESTATION_PROGRAM_ID = "AttestationHijack11111111111111111111111111";
    process.env.NEXT_PUBLIC_ESCROW_PROGRAM_ID = "EscrowHijack11111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.escrowProgramId).toBe(QUASAR_PROGRAM_ID);
    expect(profile.programs.registryProgramId).toBe(QUASAR_REGISTRY_PROGRAM_ID);
    expect(profile.programs.reputationProgramId).toBe(QUASAR_REPUTATION_PROGRAM_ID);
    expect(profile.programs.attestationProgramId).toBe(QUASAR_ATTESTATION_PROGRAM_ID);
  });

  it("applies Quasar devnet overrides only when the unsafe flag is set", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";
    process.env.ALLOW_UNSAFE_ESCROW_OVERRIDE = "true";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryLoca1111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe("RegistryLoca1111111111111111111111111111111");
    expect(profile.programs.escrowProgramId).toBe(QUASAR_PROGRAM_ID);
  });

  it("ignores a runtime public unsafe flag that was not mirrored at build time", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.NEXT_PUBLIC_ALLOW_UNSAFE_ESCROW_OVERRIDE = "true";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryLoca1111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).not.toBe("RegistryLoca1111111111111111111111111111111");
  });

  it("applies per-program overrides on devnet when the non-Next tooling fallback flag is set", async () => {
    process.env.NETWORK_PROFILE = "devnet";
    process.env.ALLOW_UNSAFE_ESCROW_OVERRIDE = "true";
    process.env.NEXT_PUBLIC_REGISTRY_PROGRAM_ID = "RegistryLoca1111111111111111111111111111111";

    const { getNetworkProfile } = await import("@/lib/config/network");
    const profile = getNetworkProfile();

    expect(profile.programs.registryProgramId).toBe("RegistryLoca1111111111111111111111111111111");
  });

  it("surfaces the mainnet gate to the app instead of throwing at module scope", async () => {
    process.env.NETWORK_PROFILE = "mainnet";
    process.env.NEXT_PUBLIC_DEMO_PROGRAM_TARGET = "quasar";

    const { PROGRAM_SUBMISSION_READY, PROGRAM_KNOWN_GAPS } = await import("@/lib/program");

    expect(PROGRAM_SUBMISSION_READY).toBe(false);
    expect(PROGRAM_KNOWN_GAPS.join(" ")).toMatch(/Quasar program target was requested for mainnet/);
  });
});
