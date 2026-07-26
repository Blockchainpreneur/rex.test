//! I8 — the mainnet build provably excludes test_amm from the CPI whitelist.
//!
//! Two flavors:
//!   `cargo test -p invariants`                        (devnet, default) —
//!       test_amm IS whitelisted, but never via the mainnet const list.
//!   `cargo test -p invariants --no-default-features`  (mainnet flavor) —
//!       test_amm is NOT whitelisted; the const carrying its id does not even
//!       compile into the binary (cfg-gated), so no code path can admit it.

use invariants::test_amm_id;
use rexfun_vault::whitelist as wl;

fn test_amm_bytes() -> [u8; 32] {
    test_amm_id().to_bytes()
}

#[test]
fn mainnet_const_list_never_contains_test_amm() {
    assert_eq!(wl::MAINNET_WHITELIST.len(), 9, "PRD §3.3.2 venue count");
    assert!(
        wl::MAINNET_WHITELIST.iter().all(|k| k.to_bytes() != test_amm_bytes()),
        "I8: test_amm leaked into the mainnet whitelist"
    );
}

#[test]
fn mainnet_venues_whitelisted() {
    for k in wl::MAINNET_WHITELIST.iter() {
        assert!(wl::is_whitelisted(k));
    }
    // Random key is rejected.
    assert!(!wl::is_whitelisted(&From::from([7u8; 32])));
}

#[cfg(feature = "devnet")]
#[test]
fn devnet_build_admits_test_amm() {
    assert!(
        wl::is_whitelisted(&From::from(test_amm_bytes())),
        "devnet feature must admit test_amm (A3)"
    );
    assert!(wl::is_test_amm(&From::from(test_amm_bytes())));
}

#[cfg(not(feature = "devnet"))]
#[test]
fn i8_mainnet_build_rejects_test_amm() {
    assert!(
        !wl::is_whitelisted(&From::from(test_amm_bytes())),
        "I8 VIOLATED: mainnet-flavor build whitelists test_amm"
    );
    assert!(!wl::is_test_amm(&From::from(test_amm_bytes())));
}
