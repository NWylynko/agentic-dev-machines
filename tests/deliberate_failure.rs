//! THROWAWAY, never merge (ADM-242): fails on purpose, to show that a recorded
//! failure stops a pull request.
#[test]
fn adm_242_fails_on_purpose() {
    panic!("ADM-242: this test fails on purpose");
}
