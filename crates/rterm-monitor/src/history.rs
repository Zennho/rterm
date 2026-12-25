use std::collections::VecDeque;

use rterm_core::HostMetricsSnapshot;

/// 固定容量的内存环形缓冲区（默认保留最近 300 个采样点）。
#[derive(Debug, Clone)]
pub struct MetricsHistory {
    capacity: usize,
    items: VecDeque<HostMetricsSnapshot>,
}

impl MetricsHistory {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            items: VecDeque::with_capacity(capacity.max(1)),
        }
    }

    /// 推入最新样本，超出容量自动淘汰最旧记录。
    pub fn push(&mut self, snapshot: HostMetricsSnapshot) {
        if self.items.len() == self.capacity {
            self.items.pop_front();
        }
        self.items.push_back(snapshot);
    }

    /// 返回按时间升序排列的历史快照副本。
    pub fn as_vec(&self) -> Vec<HostMetricsSnapshot> {
        self.items.iter().cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}

impl Default for MetricsHistory {
    fn default() -> Self {
        Self::new(300)
    }
}
