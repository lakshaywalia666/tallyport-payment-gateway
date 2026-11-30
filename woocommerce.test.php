<?php
// Run with php woocommerce.test.php. The gateway reads a simulated authenticated order response.
define('ABSPATH', __DIR__);
$hooks = [];
function add_action($name, $callback) { global $hooks; $hooks[$name][] = $callback; }
function add_filter($name, $callback) {}
function wp_parse_url($url, $component) { return parse_url($url, $component); }
function wp_safe_remote_request($url, $args) { global $row; return $row; }
function wp_remote_retrieve_response_code($response) { return 200; }
function wp_remote_retrieve_body($response) { return json_encode($response); }
function wp_json_encode($value) { return json_encode($value); }
function is_wp_error($value) { return $value instanceof WP_Error; }
function wc_get_order($id) { global $order; return $id === 12 ? $order : null; }
class WP_Error { public function __construct(public $code, public $message, public $data) {} }
class WC_Payment_Gateway {
    public $id, $method_title, $has_fields, $form_fields, $title, $enabled;
    public function init_settings() {}
    public function get_option($name) { return ['origin'=>'https://gateway.test','secret'=>'fixture'][$name] ?? ''; }
}
class FixtureOrder {
    public $status='pending', $notes=[], $meta=[], $completions=0;
    public function get_meta($key) { return $this->meta[$key] ?? ''; }
    public function update_meta_data($key,$value) { $this->meta[$key]=$value; }
    public function get_currency() { return 'INR'; }
    public function get_total() { return '12.00'; }
    public function has_status($statuses) { return in_array($this->status,(array)$statuses,true); }
    public function is_paid() { return $this->has_status(['processing','completed']); }
    public function payment_complete($id) { $this->completions++; $this->status='processing'; }
    public function add_order_note($note) { $this->notes[]=$note; }
    public function update_status($status,$note) { $this->status=$status; $this->add_order_note($note); }
    public function save() {}
}
require __DIR__.'/woocommerce.php';
$hooks['plugins_loaded'][0]();
$gateway=new WC_Tallyport();
$wpdb=new class {
    public function prepare($query,$id) { return $query; }
    public function get_var($query) { return 1; }
};
$id=str_repeat('a',48);
$row=['id'=>$id,'status'=>'paid','currency'=>'INR','amount'=>1200,'reference'=>'wc-12','sandbox'=>false];
$order=new FixtureOrder();
$order->meta['_tallyport_order']=$id;
function check($ok,$message) { if (!$ok) throw new RuntimeException($message); }
function deliver($type) {
    global $id,$gateway;
    $event=['type'=>$type,'sandbox'=>false,'order'=>['id'=>$id]];
    $request=new class($event) {
        private $timestamp;
        public function __construct(private $event) { $this->timestamp=(string)time(); }
        public function get_json_params() { return $this->event; }
        public function get_body() { return json_encode($this->event); }
        public function get_header($key) {
            return $key==='tallyport-timestamp' ? $this->timestamp : hash_hmac('sha256',$this->timestamp.'.'.$this->get_body(),'fixture');
        }
    };
    return $gateway->receive($request);
}
deliver('payment.confirmed'); deliver('payment.confirmed');
check($order->completions===1,'Repeated confirmation completed the order twice');
$row['status']='reversed';
deliver('payment.reversed'); deliver('payment.confirmed');
check($order->status==='on-hold' && count($order->notes)===1,'Reversal or stale confirmation mishandled');
$row['status']='paid'; $row['refunded_amount']=200;
deliver('refund.updated'); deliver('refund.updated');
check(count($order->notes)===2,'Changed refund total should create one review note');
$row['disputes']=[['remote'=>'dp_fixture','status'=>'needs_response']];
deliver('dispute.updated');
check(count($order->notes)===3,'Missing dispute review note');
$row['amount']=1;
check(is_wp_error(deliver('refund.updated')),'An amount mismatch was accepted');
$row['amount']=1200; $row['refunded_amount']=0; $row['disputes']=[];
foreach (['failed'=>'failed','expired'=>'cancelled','cancelled'=>'cancelled'] as $gatewayStatus=>$storeStatus) {
    $order->status='pending'; $row['status']=$gatewayStatus;
    deliver('payment.'.$gatewayStatus);
    check($order->status===$storeStatus,'Unexpected WooCommerce terminal status');
}
echo "WooCommerce order synchronization passed.\n";
