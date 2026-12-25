pub mod cookie;
pub mod local;
pub mod protocol;
pub mod proxy;

pub use cookie::{SpoofedCookie, XAuthEntry, constant_time_eq, load_local_xauthority, parse_xauthority};
pub use local::{LocalX11Endpoint, connect_local_x11, parse_display_endpoint, probe_local_x_servers, resolve_local_endpoint};
pub use protocol::{read_x11_setup_packet, rewrite_x11_setup_packet};
pub use proxy::{X11ProxyContext, proxy_x11_streams, proxy_x11_to_local};

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU64, Ordering};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_util::sync::CancellationToken;

    use super::*;

    fn build_setup(order: u8, proto_name: &[u8], proto_data: &[u8], tail: &[u8]) -> Vec<u8> {
        let u16_bytes = |v: u16| if order == b'B' { v.to_be_bytes() } else { v.to_le_bytes() };
        let pad4 = |n: usize| (n + 3) & !3;
        let mut buf = Vec::new();
        buf.push(order);
        buf.push(0);
        buf.extend_from_slice(&u16_bytes(11));
        buf.extend_from_slice(&u16_bytes(0));
        buf.extend_from_slice(&u16_bytes(proto_name.len() as u16));
        buf.extend_from_slice(&u16_bytes(proto_data.len() as u16));
        buf.extend_from_slice(&[0, 0]);
        buf.extend_from_slice(proto_name);
        buf.resize(buf.len() + (pad4(proto_name.len()) - proto_name.len()), 0);
        buf.extend_from_slice(proto_data);
        buf.resize(buf.len() + (pad4(proto_data.len()) - proto_data.len()), 0);
        buf.extend_from_slice(tail);
        buf
    }

    #[test]
    fn rewrite_setup_little_and_big_endian() {
        let fake = [0xAAu8; 16];
        let real = [0x11u8; 16];
        for order in [b'l', b'B'] {
            let raw = build_setup(order, b"MIT-MAGIC-COOKIE-1", &fake, b"TAIL");
            let out = rewrite_x11_setup_packet(&raw, &fake, Some(&real)).unwrap();
            assert_eq!(out[0], order);
            assert!(out.windows(16).any(|w| w == real));
            assert!(!out.windows(16).any(|w| w == fake));
            assert!(out.ends_with(b"TAIL"));
        }
    }

    #[test]
    fn rewrite_setup_rejects_wrong_cookie() {
        let fake = [0xAAu8; 16];
        let wrong = [0xBBu8; 16];
        let raw = build_setup(b'l', b"MIT-MAGIC-COOKIE-1", &wrong, &[]);
        assert!(rewrite_x11_setup_packet(&raw, &fake, Some(&[0x11; 16])).is_err());
    }

    #[test]
    fn parse_xauthority_extracts_matching_display() {
        let mut raw = Vec::new();
        let push_item = |buf: &mut Vec<u8>, s: &[u8]| {
            buf.extend_from_slice(&(s.len() as u16).to_be_bytes());
            buf.extend_from_slice(s);
        };
        // 条目 1：display 1（不匹配）
        raw.extend_from_slice(&256u16.to_be_bytes());
        push_item(&mut raw, b"host");
        push_item(&mut raw, b"1");
        push_item(&mut raw, b"MIT-MAGIC-COOKIE-1");
        push_item(&mut raw, &[0x22; 16]);
        // 条目 2：display 0（匹配）
        raw.extend_from_slice(&256u16.to_be_bytes());
        push_item(&mut raw, b"host");
        push_item(&mut raw, b"0");
        push_item(&mut raw, b"MIT-MAGIC-COOKIE-1");
        push_item(&mut raw, &[0x55; 16]);

        let entries = parse_xauthority(&raw, Some("0"));
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].data, vec![0x55; 16]);
    }

    #[tokio::test]
    async fn proxy_x11_streams_replaces_cookie_and_relays() {
        let fake = SpoofedCookie::from_raw([0xAB; 16]);
        let real = vec![0xCD; 16];
        let ctx = X11ProxyContext::with_explicit(
            fake.clone(),
            Some(real.clone()),
            LocalX11Endpoint::Tcp("127.0.0.1".to_owned(), 6000),
            false,
        );
        let (mut ssh_peer, ssh_stream) = tokio::io::duplex(4096);
        let (local_stream, mut xserver_peer) = tokio::io::duplex(4096);
        let tx = Arc::new(AtomicU64::new(0));
        let rx = Arc::new(AtomicU64::new(0));
        let cancel = CancellationToken::new();

        let tx_c = Arc::clone(&tx);
        let rx_c = Arc::clone(&rx);
        let cancel_c = cancel.clone();
        let task = tokio::spawn(async move {
            proxy_x11_streams(ssh_stream, local_stream, &ctx, tx_c, rx_c, cancel_c).await
        });

        let setup = build_setup(b'l', b"MIT-MAGIC-COOKIE-1", fake.raw(), &[]);
        ssh_peer.write_all(&setup).await.unwrap();

        let mut received = vec![0u8; setup.len()];
        xserver_peer.read_exact(&mut received).await.unwrap();
        assert!(received.windows(16).any(|w| w == real.as_slice()));
        assert!(!received.windows(16).any(|w| w == fake.raw()));

        xserver_peer.write_all(b"X11-OK").await.unwrap();
        let mut ack = [0u8; 6];
        ssh_peer.read_exact(&mut ack).await.unwrap();
        assert_eq!(&ack, b"X11-OK");

        drop(ssh_peer);
        drop(xserver_peer);
        task.await.unwrap().unwrap();
        assert!(tx.load(Ordering::Relaxed) >= setup.len() as u64);
        assert_eq!(rx.load(Ordering::Relaxed), 6);
    }
}
